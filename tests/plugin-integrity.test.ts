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
		env.app.vault.readBinary.mockResolvedValue(bytes);
		return env;
	}
	it('默认校验 PUT→HEAD→改链→删除按顺序执行', async () => {
		const request = vi.fn<RequestAdapter>().mockImplementation(async (params) =>
			params.method === 'HEAD' ? response({ 'Content-Length': '4', ETag: md5 }) : response());
		const env = setup(request);
		const result = await env.internals.syncNoteAttachments(note);
		expect(result).toEqual({ uploadedCount: 1, failedCount: 0 });
		expect(request.mock.calls.map(([params]) => params.method)).toEqual(['PUT', 'HEAD']);
		expect(env.contents.get(note)).toMatch(/前 !\[.*\*300\]\(https:\/\/b-125\.cos\.ap-guangzhou\.myqcloud\.com\/.*中文%281%29.png\) 后/);
		expect(env.app.vault.modify.mock.invocationCallOrder[0]).toBeGreaterThan(request.mock.invocationCallOrder[1]);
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
		await expect(env.internals.syncNoteAttachments(note)).resolves.toEqual({ uploadedCount: 0, failedCount: 1 });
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
