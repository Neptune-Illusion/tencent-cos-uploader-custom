import { describe, expect, it, vi } from 'vitest';
import { DedupeIndex, INDEX_TTL_MS, scopeId, type IndexedTransfer, type IndexStorage } from '../src/dedupe-index';
import { parseObjectsPage, CosClient } from '../src/cos-client';
import { md5ArrayBuffer } from '../src/hash';
import { ObjectVerifier } from '../src/object-verifier';
import { bytes, fakeCos, memoryStorage, page, response, settings } from './helpers/cos';

interface SavedScope { scan: { complete: boolean; marker?: string }; unhashedCandidates: Array<{ key: string; size: number; etag?: string }> }
function savedIndex(value: string) { return JSON.parse(value) as { scopes: Record<string, SavedScope> }; }

async function fixture(prefix = 'a') {
	const config = settings({ prefix }), server = fakeCos(config), store = memoryStorage(), warn = vi.fn();
	let now = 1;
	const index = new DedupeIndex(store.adapter, 'index', warn, () => now);
	const asset = { size: 4, md5: await md5ArrayBuffer(bytes('data')) };
	let sequence = 0;
	const upload = vi.fn(async (): Promise<IndexedTransfer> => {
		const key = `${prefix ? `${prefix}/` : ''}new-${++sequence}.png`;
		await server.client.putObject(key, bytes('data'), 'image/png', asset.md5);
		await new ObjectVerifier(server.client).verifyUploadedObject(key, asset);
		return { source: 'uploaded', verification: 'verified', object: { bucket: config.bucket, region: config.region, prefix, key, relativeKey: `new-${sequence}.png` } };
	});
	return { config, server, store, warn, index, asset, upload, setNow(value: number) { now = value; }, find(signal?: AbortSignal) { return index.findOrUpload(config, asset, server.client, upload, signal); } };
}

describe('ListObjects XML', () => {
	it('解析多项、实体、命名空间、零字节和空页', () => {
		const xml = '<c:ListBucketResult xmlns:c="urn:cos"><c:IsTruncated>true</c:IsTruncated><c:NextMarker>中&amp;x</c:NextMarker><c:Contents><c:Key>a/中&amp;(1).png</c:Key><c:Size>0</c:Size><c:ETag>&quot;ABC&quot;</c:ETag></c:Contents></c:ListBucketResult>';
		expect(parseObjectsPage(bytes(xml))).toEqual({ truncated: true, nextMarker: '中&x', objects: [{ key: 'a/中&(1).png', size: 0, etag: '"ABC"' }] });
		expect(parseObjectsPage(page([]).bytes).objects).toEqual([]);
	});
	it.each(['<Error>bad</Error>', '<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>x</Key><Size>-1</Size></Contents></ListBucketResult>'])('拒绝无效响应 %s', (xml) => expect(() => parseObjectsPage(bytes(xml))).toThrow());
});

describe('跨会话候选与分页', () => {
	it('多页发现旧对象，目录占位及前缀边界不进入索引，命中在线验证', async () => {
		const f = await fixture(); await f.server.add('a/old.png', 'data');
		f.server.list.mockReturnValueOnce(page([{ key: 'a/', size: 0 }, { key: 'abc/out.png', size: 4, etag: f.asset.md5 }], true, 'a/m'))
			.mockReturnValueOnce(page([{ key: 'a/old.png', size: 4, etag: `"${f.asset.md5.toUpperCase()}"` }]));
		const found = await f.find();
		expect(found).toMatchObject({ source: 'deduped', object: { key: 'a/old.png', relativeKey: 'old.png' } });
		expect(f.server.list.mock.calls.map(([prefix, marker]) => [prefix, marker])).toEqual([['a/', ''], ['a/', 'a/m']]);
		expect(f.server.heads()).toHaveLength(1); expect(f.upload).not.toHaveBeenCalled();
		const saved = savedIndex(f.store.files.get('index')!);
		expect(Object.values(saved.scopes)[0]).toMatchObject({ scan: { complete: true } });
		expect(JSON.stringify(saved)).not.toContain('abc/out'); expect(JSON.stringify(saved)).not.toContain('Secret');
	});
	it('新实例从持久索引复用，不重复列举；只缓存 key，重新生成 URL', async () => {
		const f = await fixture(); const first = await f.find();
		const index = new DedupeIndex(f.store.adapter, 'index');
		const second = await index.findOrUpload(f.config, f.asset, f.server.client, f.upload);
		expect(second.object).toEqual(first.object); expect(second.source).toBe('deduped');
		expect(f.upload).toHaveBeenCalledTimes(1); expect(f.server.list).toHaveBeenCalledTimes(1);
		expect(f.store.files.get('index')).not.toMatch(/q-sign|primary-key|Authorization/);
	});
	it('未知分片对象按大小发现、完整回读；其他大小跨会话保留', async () => {
		const f = await fixture(); await f.server.add('a/multipart', 'data', 'part-2'); await f.server.add('a/large', 'other-size', 'part-3');
		expect((await f.find()).object.key).toBe('a/multipart');
		expect(f.server.request.mock.calls.some(([req]) => req.method === 'GET' && req.url.endsWith('/a/multipart'))).toBe(true);
		const saved = savedIndex(f.store.files.get('index')!); const scope = saved.scopes[scopeId(f.config)];
		expect(scope.unhashedCandidates).toEqual([{ key: 'a/large', size: 10, etag: 'part-3' }]);
		const other = { md5: await md5ArrayBuffer(bytes('other-size')), size: 10 };
		const result = await new DedupeIndex(f.store.adapter, 'index').findOrUpload(f.config, other, f.server.client, f.upload);
		expect(result.object.key).toBe('a/large'); expect(f.upload).not.toHaveBeenCalled();
	});
	it('分片对象 HEAD 元数据发现摘要，但复用仍完整回读验证', async () => {
		const f = await fixture(); await f.server.add('a/multi', 'data', 'x-2');
		f.server.objects.get(`${f.config.bucket}.cos.${f.config.region}.myqcloud.com/a/multi`)!.metadata = f.asset.md5;
		expect((await f.find()).source).toBe('deduped'); expect(f.server.heads()).toHaveLength(1);
	});
	it('损坏、未知版本缓存重建，写入失败保留旧索引并告警', async () => {
		const f = await fixture(); f.store.files.set('index', '{bad');
		await f.find(); expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('损坏'));
		const old = f.store.files.get('index'); vi.mocked(f.store.adapter.rename).mockRejectedValue(new Error('disk'));
		await f.index.invalidate(); expect(f.store.files.get('index')).toBe(old);
		expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('跨会话缓存未保存'));
		f.store.files.set('index', '{"version":2,"scopes":{}}');
		await new DedupeIndex(f.store.adapter, 'index', f.warn).load();
		expect(f.warn).toHaveBeenCalledTimes(3);
	});
	it('目标索引已存在时先删除再 rename，兼容 Obsidian adapter.rename 不覆盖语义', async () => {
		const f = await fixture(); await f.find();
		const files = f.store.files, base = f.store.adapter;
		const adapter: IndexStorage = { ...base,
			rename: vi.fn(async (from: string, to: string) => { if (files.has(to)) throw new Error('Destination file already exists!'); files.set(to, files.get(from)!); files.delete(from); }),
			remove: vi.fn(async (path: string) => { files.delete(path); }),
		};
		const index = new DedupeIndex(adapter, 'index', f.warn, () => 1); await index.load(); await index.flush();
		expect(adapter.remove).toHaveBeenCalledWith('index'); expect(adapter.rename).toHaveBeenLastCalledWith('index.tmp', 'index');
		expect(f.warn).not.toHaveBeenCalled(); expect(files.has('index.tmp')).toBe(false);
	});
	it('不信任缓存中跨 scope 的候选或多余敏感字段', async () => {
		const f = await fixture();
		f.store.files.set('index', JSON.stringify({ version: 1, scopes: { injected: { ...f.config, entries: { [f.asset.md5]: [{ key: 'abc/out', md5: f.asset.md5, size: 4, evidence: 'verified-upload', secretKey: 'never-copy' }] }, unhashedCandidates: [], scan: { complete: true, completedAt: Date.now() } } } }));
		await f.find(); expect(f.upload).toHaveBeenCalledOnce(); expect(f.store.files.get('index')).not.toContain('never-copy');
	});
	it('TTL 内不重复扫描，过期重新全扫并合并，手动失效也重建', async () => {
		const f = await fixture(); await f.index.ensureScopeIndexed(f.config, f.server.client);
		await f.index.ensureScopeIndexed(f.config, f.server.client); expect(f.server.list).toHaveBeenCalledTimes(1);
		f.setNow(INDEX_TTL_MS + 2); await f.index.ensureScopeIndexed(f.config, f.server.client); expect(f.server.list).toHaveBeenCalledTimes(2);
		await f.index.invalidate(f.config); await f.index.ensureScopeIndexed(f.config, f.server.client); expect(f.server.list).toHaveBeenCalledTimes(3);
	});
	it('同 scope 不同 hash 并发共享分页扫描', async () => {
		const f = await fixture(); let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
		f.server.list.mockImplementationOnce(async () => { await gate; return page([]); });
		const a = f.index.ensureScopeIndexed(f.config, f.server.client), b = f.index.ensureScopeIndexed(f.config, f.server.client);
		release(); await Promise.all([a, b]); expect(f.server.list).toHaveBeenCalledOnce();
	});
});

describe('权限、损坏候选、取消与并发', () => {
	it('403 仅列举降级：新上传继续，后续命中仍在线验证，未命中不反复列举', async () => {
		const f = await fixture(); f.server.setListStatus(403);
		await f.find(); expect((await f.find()).source).toBe('deduped');
		await f.index.findOrUpload(f.config, { md5: '0'.repeat(32), size: 9 }, f.server.client, f.upload);
		expect(f.server.request.mock.calls.filter(([req]) => req.url.includes('max-keys'))).toHaveLength(1);
		expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('去重仅覆盖已知索引'));
	});
	it.each(['missing', 'corrupt', 'size'])('候选 %s 不能复用，回退新 PUT', async (kind) => {
		const f = await fixture(); const first = await f.find(); const id = `${f.config.bucket}.cos.${f.config.region}.myqcloud.com/${first.object.key}`;
		if (kind === 'missing') f.server.objects.delete(id);
		else f.server.objects.set(id, { body: bytes(kind === 'size' ? 'different-size' : 'evil'), etag: '0'.repeat(32) });
		expect((await f.find()).source).toBe('uploaded'); expect(f.upload).toHaveBeenCalledTimes(2);
	});
	it('对象 HEAD 403 直接失败，不以新上传绕过读取鉴权', async () => {
		const f = await fixture(); const first = await f.find();
		f.server.objects.get(`${f.config.bucket}.cos.${f.config.region}.myqcloud.com/${first.object.key}`)!.headStatus = 403;
		await expect(f.find()).rejects.toThrow('HTTP 403'); expect(f.upload).toHaveBeenCalledOnce();
	});
	it('相同 hash 并发仅一次 PUT，等待者重新验证；失败航班不永久占锁', async () => {
		const f = await fixture(); const results = await Promise.all([f.find(), f.find(), f.find()]);
		expect(results.map((item) => item.source)).toEqual(['uploaded', 'deduped', 'deduped']); expect(f.upload).toHaveBeenCalledOnce(); expect(f.server.heads()).toHaveLength(3);
		const g = await fixture(); g.upload.mockRejectedValueOnce(new Error('network'));
		const failed = await Promise.allSettled([g.find(), g.find()]); expect(failed.map((item) => item.status)).toEqual(['rejected', 'fulfilled']);
	});
	it('取消分页保存进度，重启从 marker 恢复；不发布完整扫描', async () => {
		const f = await fixture(), abort = new AbortController();
		f.server.list.mockImplementationOnce(() => { abort.abort(); return page([{ key: 'a/first', size: 1, etag: '0'.repeat(32) }], true, 'a/first'); });
		await expect(f.find(abort.signal)).rejects.toThrow('取消'); expect(f.upload).not.toHaveBeenCalled();
		const saved = savedIndex(f.store.files.get('index')!); expect(saved.scopes[scopeId(f.config)].scan).toMatchObject({ complete: false, marker: 'a/first' });
		await new DedupeIndex(f.store.adapter, 'index').ensureScopeIndexed(f.config, f.server.client);
		expect(f.server.list.mock.calls[1][1]).toBe('a/first');
	});
	it('中间页失败保留 marker，重复 marker/无进展不会无限循环', async () => {
		const f = await fixture(); f.server.list.mockReturnValueOnce(page([], true, 'a/m')).mockReturnValueOnce(response(500));
		await f.index.ensureScopeIndexed(f.config, f.server.client);
		expect(savedIndex(f.store.files.get('index')!).scopes[scopeId(f.config)].scan).toMatchObject({ complete: false, marker: 'a/m' });
		f.server.list.mockReturnValueOnce(page([], true, 'a/m'));
		await f.index.ensureScopeIndexed(f.config, f.server.client); expect(f.server.list).toHaveBeenCalledTimes(3);
	});
	it('主备不同桶、地域、前缀均独立且 scope id 无分隔符碰撞', async () => {
		const f = await fixture(); await f.find();
		for (const config of [settings({ prefix: 'abc' }), settings({ bucket: 'backup-125', prefix: 'a' }), settings({ region: 'ap-beijing', prefix: 'a' })]) {
			const client = new CosClient(config, { secretId: 'id', secretKey: 'key' }, f.server.request);
			await f.index.ensureScopeIndexed(config, client);
		}
		expect(Object.keys(savedIndex(f.store.files.get('index')!).scopes)).toHaveLength(4);
		expect(scopeId({ bucket: 'a|b', region: 'c', prefix: 'd' })).not.toBe(scopeId({ bucket: 'a', region: 'b|c', prefix: 'd' }));
	});
});

describe('未知摘要的读取预算', () => {
	it('同大小分片候选逐个读，找到匹配即停止，匹配对象仅完整 GET 一次', async () => {
		const f = await fixture(); await f.server.add('a/first', 'evil', 'part-2'); await f.server.add('a/second', 'data', 'part-2'); await f.server.add('a/third', 'data', 'part-2');
		expect((await f.find()).object.key).toBe('a/second');
		const reads = f.server.request.mock.calls.filter(([req]) => req.method === 'GET' && !req.url.includes('max-keys'));
		expect(reads.map(([req]) => new URL(req.url).pathname)).toEqual(['/a/first', '/a/second']);
	});
	it('超预算分片对象保留候选，不完整回读，也不伪造 MD5', async () => {
		const f = await fixture(), size = 65 * 1024 * 1024;
		f.server.list.mockReturnValueOnce(page([{ key: 'a/big', size, etag: 'part-2' }]));
		const request = f.server.request.getMockImplementation()!; f.server.request.mockImplementation(async (req) => req.method === 'HEAD' && req.url.endsWith('/a/big') ? response(200, new ArrayBuffer(0), { 'content-length': String(size), etag: 'part-2' }) : request(req));
		await f.index.findOrUpload(f.config, { md5: '0'.repeat(32), size }, f.server.client, f.upload);
		expect(f.server.request.mock.calls.filter(([req]) => req.method === 'GET' && !req.url.includes('max-keys'))).toHaveLength(0);
		expect(savedIndex(f.store.files.get('index')!).scopes[scopeId(f.config)].unhashedCandidates).toMatchObject([{ key: 'a/big', size }]);
	});
});
