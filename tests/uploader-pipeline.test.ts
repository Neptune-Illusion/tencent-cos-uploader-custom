import { describe, expect, it, vi } from 'vitest';
import { TencentCosUploader, BackupUploadError } from '../src/uploader';
import { DedupeIndex } from '../src/dedupe-index';
import { TransferStatistics } from '../src/transfer-statistics';
import { md5ArrayBuffer } from '../src/hash';
import { bytes, fakeCos, memoryStorage, response, settings } from './helpers/cos';

const note = { noteName: 'Note', notePath: 'Note.md' };
const file = (name = 'a.png', text = 'data') => new File([text], name, { type: 'image/png' });
function fixture(overrides: Parameters<typeof settings>[0] = {}) {
	const config = settings({ enableBackupBucket: true, backupBucket: 'backup-125', backupRegion: 'ap-beijing', prefix: 'primary-prefix', backupPrefix: 'backup-prefix', enableCustomNaming: true, namingPattern: '{notename}-{counter}', ...overrides });
	const server = fakeCos(config), store = memoryStorage(), warn = vi.fn(), index = new DedupeIndex(store.adapter, 'index', warn);
	const uploader = new TencentCosUploader(config, { request: server.request, index, warn });
	return { config, server, store, warn, index, uploader };
}

describe('FR-02 门面与计数', () => {
	it('同内容不同名、不同篇和新会话均只 PUT 一次，重签当前域名与 URL', async () => {
		const f = fixture({ enableBackupBucket: false });
		const first = await f.uploader.uploadFile(file(), note);
		const second = await f.uploader.uploadFile(file('other.jpg'), { noteName: 'Other', notePath: 'Other.md' });
		const nextSettings = { ...f.config, customDomain: 'https://cdn.example.com', allowCustomCdnDomain: true };
		const next = new TencentCosUploader(nextSettings, { request: f.server.request, index: new DedupeIndex(f.store.adapter, 'index') });
		const third = await next.uploadFile(file('new.png'));
		expect(first.source).toBe('uploaded'); expect(second.source).toBe('deduped'); expect(third.url).toBe(`https://cdn.example.com/${first.object.key}`);
		expect(f.server.puts()).toHaveLength(1); expect(f.server.heads()).toHaveLength(3);
	});
	it('并发同内容仅一次主 PUT；不同内容顺序分配 counter；去重不占 counter', async () => {
		const f = fixture({ enableBackupBucket: false });
		const [a, b] = await Promise.all([f.uploader.uploadFile(file(), note), f.uploader.uploadFile(file('b.png'), note)]);
		const c = await f.uploader.uploadFile(file('c.png', 'new-data'), note);
		expect([a.source, b.source, c.source]).toEqual(['uploaded', 'deduped', 'uploaded']); expect(c.object.relativeKey).toBe('Note-2.png');
	});
	it('关闭去重完全绕过扫描，保持图片与验证；同内容仍实际上传', async () => {
		const f = fixture({ enableBackupBucket: false, dedupeByHash: false });
		await f.uploader.uploadFile(file(), note); await f.uploader.uploadFile(file(), note);
		expect(f.server.puts()).toHaveLength(2); expect(f.server.list).not.toHaveBeenCalled(); expect(f.store.adapter.read).not.toHaveBeenCalled(); expect(f.server.heads()).toHaveLength(2);
	});
	it('关闭上传校验的 PUT 是 put-only；下次命中仍 HEAD 校验', async () => {
		const f = fixture({ enableBackupBucket: false, verifyAfterUpload: false });
		expect((await f.uploader.uploadFile(file(), note)).verification).toBe('skipped'); expect(f.server.heads()).toHaveLength(0);
		expect(f.store.files.get('index')).toContain('put-only');
		expect((await f.uploader.uploadFile(file(), note)).verification).toBe('verified'); expect(f.server.heads()).toHaveLength(1);
	});
	it('校验失败的 PUT 消耗一个 counter，重试使用下一序号；网络对象数仍如实记录', async () => {
		const f = fixture({ enableBackupBucket: false }); const statistics = new TransferStatistics();
		const original = f.server.request.getMockImplementation()!;
		f.server.request.mockImplementation(async (req) => req.method === 'HEAD' ? response(403) : original(req));
		await expect(f.uploader.uploadFile(file(), note, { onPut: statistics.recordPut })).rejects.toThrow('HTTP 403');
		f.server.request.mockImplementation(original);
		const result = await f.uploader.uploadFile(file('b.png', 'next'), note, { onPut: statistics.recordPut });
		expect(result.object.relativeKey).toBe('Note-2.png'); expect(statistics.snapshot()).toMatchObject({ uploadedCount: 0, uploadedObjectCount: 2 });
	});
});

describe('FR-08 备份与失败策略', () => {
	it('双桶相同字节、各自验证，备份不带主 prefix；下次两个作用域均复用', async () => {
		const f = fixture(); const a = await f.uploader.uploadFile(file(), note), b = await f.uploader.uploadFile(file('b.png'), note);
		expect(a.backup).toMatchObject({ status: 'uploaded', object: { key: 'backup-prefix/Note-1.png', relativeKey: 'Note-1.png' } }); expect(b.backup.status).toBe('deduped');
		expect(b.source).toBe('deduped'); expect(a.url).toContain('/primary-prefix/'); expect(f.server.puts()).toHaveLength(2); expect(f.server.heads()).toHaveLength(4);
		expect(f.server.puts().map(([req]) => req.body)).toEqual([bytes('data'), bytes('data')]);
	});
	it('主命中旧对象也补备份，以旧主 key 去一次前缀得到相对路径，不增主 counter', async () => {
		const f = fixture(); await f.server.add('primary-prefix/old/path.png', 'data');
		const a = await f.uploader.uploadFile(file(), note); expect(a.source).toBe('deduped'); expect(a.backup.object?.key).toBe('backup-prefix/old/path.png');
		const b = await f.uploader.uploadFile(file('b.png', 'next'), note); expect(b.object.relativeKey).toBe('Note-1.png');
	});
	it('备份可复用不同 key 的已有相同内容，主备索引互不误命中', async () => {
		const f = fixture(); await f.server.add('backup-prefix/other.png', 'data', undefined, 'backup-125.cos.ap-beijing.myqcloud.com');
		const result = await f.uploader.uploadFile(file(), note);
		expect(result.source).toBe('uploaded'); expect(result.backup).toMatchObject({ status: 'deduped', object: { key: 'backup-prefix/other.png' } }); expect(f.server.puts()).toHaveLength(1);
	});
	it.each(['warn', 'abort'] as const)('备份 PUT 失败 %s：主索引保留，重跑复用主对象并重试备份', async (policy) => {
		const f = fixture({ backupFailurePolicy: policy }); const original = f.server.request.getMockImplementation()!;
		f.server.request.mockImplementation(async (req) => req.method === 'PUT' && req.url.includes('backup-125') ? response(500) : original(req));
		if (policy === 'abort') {
			const error = await f.uploader.uploadFile(file(), note).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(BackupUploadError); expect(error).toMatchObject({ failure: { stage: 'backup', httpStatus: 500 }, primaryObject: { key: 'primary-prefix/Note-1.png' } });
		} else {
			const result = await f.uploader.uploadFile(file(), note); expect(result.backup.status).toBe('failed'); expect(result.warnings.join('')).toContain('已有远程链接不会');
		}
		f.server.request.mockImplementation(original);
		const retried = await f.uploader.uploadFile(file(), note); expect(retried.source).toBe('deduped'); expect(retried.backup.status).toBe('uploaded');
		expect(f.server.puts().filter(([req]) => req.url.includes('primary-125'))).toHaveLength(1);
	});
	it.each(['warn', 'abort'] as const)('备份 HEAD 验证失败 %s 不能伪称成功', async (policy) => {
		const f = fixture({ backupFailurePolicy: policy }), original = f.server.request.getMockImplementation()!;
		f.server.request.mockImplementation(async (req) => req.method === 'HEAD' && req.url.includes('backup-125') ? response(200, new ArrayBuffer(0), { 'content-length': '4', etag: '0'.repeat(32) }) : original(req));
		if (policy === 'abort') await expect(f.uploader.uploadFile(file(), note)).rejects.toThrow('备份失败');
		else expect((await f.uploader.uploadFile(file(), note)).backup.status).toBe('failed');
	});
	it('备份冲突不覆盖、不改后缀；主链接保持成功，返回具体失败 key', async () => {
		const f = fixture({ dedupeByHash: false }); await f.server.add('backup-prefix/Note-1.png', 'different', undefined, 'backup-125.cos.ap-beijing.myqcloud.com');
		const result = await f.uploader.uploadFile(file(), note); expect(result.backup.error).toMatchObject({ httpStatus: 409, key: 'backup-prefix/Note-1.png' }); expect(result.url).toContain('/Note-1.png'); expect(f.server.puts()).toHaveLength(2);
	});
	it.each([{ backupBucket: '' }, { backupRegion: '' }, { backupSecretId: 'only-id' }, { backupSecretKey: 'only-key' }])('配置不完整按策略进入结果 %j', async (incomplete) => {
		const f = fixture(incomplete); expect((await f.uploader.uploadFile(file(), note)).backup.status).toBe('failed');
		f.config.backupFailurePolicy = 'abort'; await expect(f.uploader.uploadFile(file(), note)).rejects.toThrow('备份失败');
	});
	it('相同有效目标只验证并提示无跨桶冗余，不递归上传', async () => {
		const f = fixture({ backupBucket: 'primary-125', backupRegion: 'ap-guangzhou', backupPrefix: '/primary-prefix/' });
		const result = await f.uploader.uploadFile(file(), note); expect(result.backup.status).toBe('deduped'); expect(result.backup.object).toEqual(result.object);
		expect(f.server.puts()).toHaveLength(1); expect(result.warnings).toContain('主备有效目标完全相同，实际没有跨桶冗余');
	});
	it('配置、主备凭据在异步准备之前冻结，独立加密凭据按角色使用', async () => {
		const f = fixture({ encryptSecretKey: true, backupSecretId: 'backup-id', backupSecretKey: '', backupSecretKeyEncrypted: { ciphertext: 'encrypted', iv: '', salt: '', iterations: 210000 } });
		const credentials = vi.fn((role = 'primary') => ({ secretId: `${role}-id`, secretKey: `${role}-key` }));
		let release!: (value: ArrayBuffer) => void; const source = file(); vi.spyOn(source, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { release = resolve; }));
		const uploader = new TencentCosUploader(f.config, { credentials, request: f.server.request, index: f.index });
		const uploading = uploader.uploadFile(source, note); f.config.backupBucket = 'changed-125'; release(bytes('data')); const result = await uploading;
		expect(credentials).toHaveBeenCalledWith('backup'); expect(result.backup.object?.bucket).toBe('backup-125');
		expect(f.server.puts().map(([req]) => req.headers?.Authorization)).toEqual([expect.stringContaining('q-ak=primary-id'), expect.stringContaining('q-ak=backup-id')]);
	});
});

describe('最终图片字节与统计', () => {
	it('图片只处理一次，MD5、主备 Content-Type、扩展名和显式模板均跟随实际输出', async () => {
		const f = fixture({ namingPattern: '{hash8}-{counter}.jpg' }); const content = bytes('webp-output'), md5 = await md5ArrayBuffer(content);
		const prepare = vi.fn(async () => ({ bytes: content, filename: 'a.webp', extension: 'webp', contentType: 'image/webp', md5, sourceMd5: 'original-md5', size: content.byteLength, warnings: [], transformed: true }));
		const uploader = new TencentCosUploader(f.config, { request: f.server.request, index: f.index, imagePipeline: { prepare } });
		const result = await uploader.uploadFile(file(), note);
		expect(prepare).toHaveBeenCalledOnce(); expect(result.object.relativeKey).toBe(`${md5.slice(0, 8)}-1.webp`); expect(result.sourceMd5).toBe('original-md5');
		for (const [req] of f.server.puts()) { expect(req.body).toEqual(content); expect(req.headers?.['Content-Type']).toBe('image/webp'); }
		expect(result.displayName).toBe(`${md5.slice(0, 8)}-1`);
	});
	it('相同源文件处理后字节变化不能错误去重；回退警告只通知一次', async () => {
		const f = fixture({ enableBackupBucket: false });
		await f.uploader.uploadFile(file(), note);
		f.config.convertToWebp = true; // Node 无 DOM，回退完整原图，仍按原字节去重。
		const fallback = await f.uploader.uploadFile(file(), note); expect(fallback.source).toBe('deduped'); expect(f.warn).toHaveBeenCalledWith('图片处理失败，已回退原图上传');
		expect(f.warn.mock.calls.filter(([message]) => message === '图片处理失败，已回退原图上传')).toHaveLength(1);
		const changed = await f.uploader.uploadFile(file('a.png', 'changed'), note); expect(changed.source).toBe('uploaded');
	});
	it('对象 PUT、唯一去重资源、已提交引用和备份告警分别统计；abort 后主 PUT 仍计数', async () => {
		const f = fixture(); const statistics = new TransferStatistics();
		const a = await f.uploader.uploadFile(file(), note, { onPut: statistics.recordPut });
		const b = await f.uploader.uploadFile(file('b.png'), note, { onPut: statistics.recordPut });
		statistics.recordCommitted(a); statistics.recordCommitted(b); statistics.recordCommitted(b);
		const warned = { ...b, backup: { status: 'failed' as const } }; statistics.recordCommitted(warned);
		expect(statistics.snapshot()).toEqual({ uploadedCount: 4, uploadedObjectCount: 1, backupUploadedObjectCount: 1, dedupedCount: 1, dedupedReferenceCount: 3, backupWarningCount: 1 });
	});
});

describe('上传关键链收尾与命名边界', () => {
	it('主 PUT 已开始后取消，仍完成主校验及备份，不留下半条成功链', async () => {
		const f = fixture(), abort = new AbortController(), original = f.server.request.getMockImplementation()!;
		f.server.request.mockImplementation(async (req) => {
			const result = await original(req); if (req.method === 'PUT' && req.url.includes('primary-125')) abort.abort(); return result;
		});
		const result = await f.uploader.uploadFile(file(), note, { signal: abort.signal }); expect(result.backup.status).toBe('uploaded'); expect(f.server.puts()).toHaveLength(2);
	});
	it('备份路径过长按 warn 返回失败结果，失败 key 构造不覆盖主桶成功', async () => {
		const f = fixture({ backupPrefix: 'x'.repeat(1024) }); const result = await f.uploader.uploadFile(file(), note);
		expect(result.source).toBe('uploaded'); expect(result.backup.status).toBe('failed'); expect(result.backup.error?.key).toContain('Note-1.png');
	});
	it('无效 key 没有发 PUT，不占 counter；修正模板后的首个序号仍为 1', async () => {
		const f = fixture({ enableBackupBucket: false, namingPattern: 'x'.repeat(1024) }); await expect(f.uploader.uploadFile(file(), note)).rejects.toThrow('1024');
		f.config.namingPattern = '{counter}'; const result = await f.uploader.uploadFile(file(), note); expect(result.object.relativeKey).toBe('1.png'); expect(f.server.puts()).toHaveLength(1);
	});
	it('主备同内容并发合并各自上传，主成功后不会漏备份', async () => {
		const f = fixture(); const results = await Promise.all([f.uploader.uploadFile(file(), note), f.uploader.uploadFile(file('b.png'), note)]);
		expect(f.server.puts()).toHaveLength(2); expect(results.map((item) => item.backup.status).sort()).toEqual(['deduped', 'uploaded']);
	});
});
