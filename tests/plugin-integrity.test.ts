import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TencentCosUploader } from '../src/uploader';
import type { ObjectResponse, RequestAdapter } from '../src/cos-client';
import { CONFIGURED, createEnv, makeFile } from './helpers/env';

vi.mock('../src/modal', () => import('./mocks/modal'));
vi.mock('../src/image-resizer', () => import('./mocks/image-resizer'));

const bytes = new TextEncoder().encode('data').buffer;
const md5 = createHash('md5').update(new Uint8Array(bytes)).digest('hex');
const note = makeFile('notes/n.md'), image = makeFile('assets/中文(1).png');
const source = '前 ![[assets/中文(1).png|300]] 后';
function response(headers: Record<string, string> = {}, status = 200): ObjectResponse {
	return { status, headers, bytes };
}
afterEach(() => vi.restoreAllMocks());

describe('FR-01 real uploader → note boundary', () => {
	function setup(request: RequestAdapter) {
		const env = createEnv({ ...CONFIGURED, publicRead: true, deleteLocalAfterUpload: true });
		env.plugin.uploader = new TencentCosUploader(env.plugin.settings, { request });
		env.contents.set(note, source);
		env.app.metadataCache.getFirstLinkpathDest.mockReturnValue(image);
		env.app.vault.readBinary.mockResolvedValue(bytes); env.app.vault.getFiles.mockReturnValue([note, image]);
		return env;
	}
	it('默认校验 PUT→HEAD→改链→删除按顺序执行', async () => {
		const request = vi.fn<RequestAdapter>().mockImplementation(async (params) =>
			params.method === 'HEAD' ? response({ 'Content-Length': '4', ETag: md5 }) : response());
		const env = setup(request);
		const result = await env.internals.syncNoteAttachments(note);
		expect(result).toMatchObject({ uploadedCount: 1, failedCount: 0 });
		expect(request.mock.calls.map(([params]) => params.method)).toEqual(['GET', 'PUT', 'HEAD']);
		expect(env.contents.get(note)).toMatch(/前 !\[.*\*300\]\(https:\/\/b-125\.cos\.ap-guangzhou\.myqcloud\.com\/.*中文%281%29.png\) 后/);
		expect(env.app.vault.modify.mock.invocationCallOrder[0]).toBeGreaterThan(request.mock.invocationCallOrder[2]);
		expect(env.app.fileManager.trashFile.mock.invocationCallOrder[0]).toBeGreaterThan(env.app.vault.modify.mock.invocationCallOrder[0]);
	});
	it.each(['length', 'md5', 'network'] as const)('%s 校验失败，原文与本地文件均保留', async (failure) => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const request = vi.fn<RequestAdapter>().mockImplementation(async (params) => {
			if (params.method === 'PUT') return response();
			if (failure === 'network') throw new Error('offline');
			return response({ 'content-length': failure === 'length' ? '5' : '4', etag: failure === 'md5' ? '0'.repeat(32) : md5 });
		});
		const env = setup(request);
		await expect(env.internals.syncNoteAttachments(note)).resolves.toMatchObject({ uploadedCount: 0, failedCount: 1 });
		expect(env.contents.get(note)).toBe(source);
		expect(env.app.vault.modify).not.toHaveBeenCalled();
		expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it.each(['length', 'md5', 'no-digest'] as const)('下载 %s 失败，不创建本地文件，不改链', async (failure) => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const request = vi.fn<RequestAdapter>().mockResolvedValue(response({
			'content-length': failure === 'length' ? '5' : '4',
			...(failure !== 'no-digest' ? { etag: failure === 'md5' ? '0'.repeat(32) : md5 } : {}),
		}));
		const env = setup(request);
		const remote = '![a](https://b-125.cos.ap-guangzhou.myqcloud.com/old/image.png)';
		env.contents.set(note, remote);
		await expect(env.internals.downloadCosAttachmentsInNote(note)).resolves.toEqual({ downloadedCount: 0, failedCount: 1 });
		expect(env.contents.get(note)).toBe(remote);
		expect(env.app.vault.createBinary).not.toHaveBeenCalled();
		expect(env.app.vault.modify).not.toHaveBeenCalled();
	});
	it('HEAD 在途时锁定会话，收尾后禁止笔记写入与删除', async () => {
		let finish!: (response: ObjectResponse) => void;
		let entered!: () => void;
		const enteredHead = new Promise<void>((resolve) => { entered = resolve; });
		const head = new Promise<ObjectResponse>((resolve) => { finish = resolve; });
		const request = vi.fn<RequestAdapter>().mockImplementation(async (params) => {
			if (params.method === 'HEAD') { entered(); return head; }
			return response();
		});
		const env = setup(request);
		const syncing = env.internals.syncNoteAttachments(note);
		await enteredHead;
		env.plugin.lockCredentials();
		finish(response({ 'content-length': '4', etag: md5 }));
		await expect(syncing).rejects.toThrow('密钥已锁定');
		expect(env.contents.get(note)).toBe(source);
		expect(env.app.vault.modify).not.toHaveBeenCalled();
		expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
});

describe('FR-02/08 笔记提交、删除与统计边界', () => {
	async function setup(policy: 'warn' | 'abort') {
		const { fakeCos, settings } = await import('./helpers/cos');
		const config = settings({ enableBackupBucket: true, backupBucket: 'backup-125', backupRegion: 'ap-beijing', backupFailurePolicy: policy, deleteLocalAfterUpload: true });
		const server = fakeCos(config), env = createEnv(config);
		const request = server.request.getMockImplementation()!;
		server.request.mockImplementation(async (params) => params.url.includes('backup-125') && params.method === 'PUT' ? { status: 500, headers: {}, bytes: new ArrayBuffer(0) } : request(params));
		env.plugin.uploader = new TencentCosUploader(env.plugin.settings, { request: server.request });
		env.contents.set(note, source); env.app.metadataCache.getFirstLinkpathDest.mockReturnValue(image); env.app.vault.readBinary.mockResolvedValue(bytes); env.app.vault.getFiles.mockReturnValue([note, image]);
		return { env, server };
	}
	it('warn 主链接落盘后允许删除，失败备份独立计入警告', async () => {
		const { env } = await setup('warn'); const result = await env.internals.syncNoteAttachments(note);
		expect(result).toMatchObject({ uploadedCount: 1, failedCount: 0, uploadedObjectCount: 1, backupUploadedObjectCount: 0, backupWarningCount: 1 }); expect(env.contents.get(note)).not.toBe(source); expect(env.app.fileManager.trashFile).toHaveBeenCalledOnce();
	});
	it('abort 保留原文和本地，重跑仅复用主桶，仍不删除', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const { env, server } = await setup('abort');
		expect(await env.internals.syncNoteAttachments(note)).toMatchObject({ uploadedCount: 0, failedCount: 1, uploadedObjectCount: 1, backupWarningCount: 0 });
		expect(await env.internals.syncNoteAttachments(note)).toMatchObject({ uploadedCount: 0, failedCount: 1, uploadedObjectCount: 0 });
		expect(env.contents.get(note)).toBe(source); expect(env.app.vault.modify).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		expect(server.puts().filter(([req]) => req.url.includes('primary-125'))).toHaveLength(1);
	});
	it('重复引用与同内容不同路径分别统计引用和对象，去重后写回失败仍不删除', async () => {
		const { env } = await setup('warn');
		await env.internals.syncNoteAttachments(note); // 首次上传建索引。
		const other = makeFile('assets/other.png'); env.contents.set(note, '![[assets/中文(1).png]]\n![[assets/other.png]]\n![[assets/other.png]]');
		env.app.metadataCache.getFirstLinkpathDest.mockImplementation((path) => path.includes('other') ? other : image);
		const stats = await env.internals.syncNoteAttachments(note); expect(stats).toMatchObject({ uploadedCount: 3, uploadedObjectCount: 0, dedupedCount: 1, dedupedReferenceCount: 3 });
		env.app.fileManager.trashFile.mockClear(); env.contents.set(note, source); env.app.vault.modify.mockRejectedValueOnce(new Error('disk'));
		await expect(env.internals.syncNoteAttachments(note)).rejects.toThrow('disk'); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
});

describe('插件索引适配器', () => {
	it('使用插件目录独立缓存，上传器重建与插件重启后仍在线复用', async () => {
		const { requestUrl } = await import('obsidian');
		const { fakeCos, memoryStorage, settings } = await import('./helpers/cos');
		const config = settings(), server = fakeCos(config), store = memoryStorage();
		const adapter = async (params: Parameters<typeof requestUrl>[0]) => {
			const result = await server.request(params as Parameters<typeof server.request>[0]);
			return { status: result.status, headers: result.headers, arrayBuffer: result.bytes, text: '', json: {} };
		};
		vi.mocked(requestUrl).mockImplementation(adapter as unknown as typeof requestUrl);
		const makeEnv = () => {
			const env = createEnv(config); Object.assign(env.app.vault, { adapter: store.adapter, configDir: '.custom-config' });
			Object.assign(env.plugin.manifest, { dir: '.custom-config/plugins/custom', id: 'custom' }); return env;
		};
		const env = makeEnv(), uploader = await env.plugin.ensureUploader();
		const first = await uploader.uploadFile(new File(['data'], 'a.png'));
		expect(store.files.has('.custom-config/plugins/custom/cos-index.v1.json')).toBe(true);
		env.plugin.lockCredentials(); const rebuilt = await env.plugin.ensureUploader();
		expect((await rebuilt.uploadFile(new File(['data'], 'b.png'))).source).toBe('deduped');
		const next = makeEnv(), nextUploader = await next.plugin.ensureUploader();
		expect((await nextUploader.uploadFile(new File(['data'], 'c.png'))).object.key).toBe(first.object.key); expect(server.puts()).toHaveLength(1);
		vi.mocked(requestUrl).mockReset();
	});
});
