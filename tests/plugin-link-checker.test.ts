import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RequestUrlParam } from 'obsidian';
import { CONFIGURED, createEnv, makeFile } from './helpers/env';
import { editableView } from './helpers/editor';
import { deferred } from './helpers/sync';
import { Notice, requestUrl } from './mocks/obsidian';
import { TencentCosUploader as FakeUploader } from './mocks/uploader';
import { requestMasterPassword, requestOrphanCheck, showLinkCheckReport } from './mocks/modal';
import { encryptSecret } from '../src/secret-crypto';
import { page } from './helpers/cos';

vi.mock('../src/uploader', () => import('./mocks/uploader'));
vi.mock('../src/modal', () => import('./mocks/modal'));
vi.mock('../src/image-resizer', () => import('./mocks/image-resizer'));
const origin = 'https://b-125.cos.ap-guangzhou.myqcloud.com';
const command = (env: ReturnType<typeof createEnv>) => env.pluginMocks.addCommand.mock.calls.find(([item]) => item.id === 'check-cos-links')![0].callback();
const reply = (status = 200, arrayBuffer = new ArrayBuffer(0)) => ({ status, headers: {}, arrayBuffer, text: '', json: {} });
const request = vi.mocked(requestUrl) as unknown as Mock<(params: RequestUrlParam) => Promise<ReturnType<typeof reply>>>;
beforeEach(() => { Notice.reset(); FakeUploader.reset(); vi.mocked(requestOrphanCheck).mockResolvedValue(false); request.mockResolvedValue(reply()); });

describe('FR-04 命令只读集成', () => {
	it('无密钥也能检查原 URL，含未保存编辑器/排除/备份笔记，无上传写删与设置落盘', async () => {
		const env = createEnv({ bucket: 'b-125', region: 'ap-guangzhou', excludedFolders: 'Archive' }); await env.plugin.onload();
		const note = makeFile('Archive/a-backup.md'); editableView(env, note, `![a](${origin}/a.png)`);
		env.contents.set(note, '磁盘旧文'); await command(env);
		expect(showLinkCheckReport).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('HTTP 200：1'));
		expect(requestMasterPassword).not.toHaveBeenCalled(); expect(FakeUploader.instances).toHaveLength(0);
		for (const fn of [env.app.vault.modify, env.app.vault.process, env.app.vault.readBinary, env.app.vault.createBinary, env.app.vault.delete, env.app.fileManager.trashFile, env.pluginMocks.saveData]) expect(fn).not.toHaveBeenCalled();
		expect(requestUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: `${origin}/a.png`, method: 'HEAD' }));
	});
	it('加密状态普通体检不解锁；孤儿检测解锁不恢复暂缓自动上传', async () => {
		const encrypted = await encryptSecret('key', 'pass', 'primary');
		const env = createEnv({ ...CONFIGURED, encryptSecretKey: true, secretKey: '', secretKeyEncrypted: encrypted }); await env.plugin.onload();
		const note = makeFile('n.md'), pic = makeFile('pic.png'); env.app.vault.getFiles.mockReturnValue([note, pic]); env.app.workspace.getActiveFile.mockReturnValue(note);
		env.contents.set(note, `![a](${origin}/a.png)\n![[pic.png]]`); env.handler<(file: unknown) => void>('vault:create')(pic);
		await command(env); expect(requestMasterPassword).not.toHaveBeenCalled();
		vi.mocked(requestOrphanCheck).mockResolvedValueOnce(true);
		vi.mocked(requestMasterPassword).mockResolvedValueOnce({ password: 'pass', confirmation: '', oldPassword: '' });
		request.mockImplementation(async params => {
			if (typeof params !== 'string' && params.url.includes('max-keys')) return reply(200, page([{ key: 'orphan.png', size: 9 }]).bytes);
			return reply();
		});
		await command(env);
		expect(showLinkCheckReport).toHaveBeenLastCalledWith(expect.anything(), expect.stringContaining('孤儿对象：1；总字节：9'));
		expect(FakeUploader.instances).toHaveLength(0); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.pluginMocks.saveData).not.toHaveBeenCalled();
		const requests = request.mock.calls.map(([params]) => params).filter(params => typeof params !== 'string');
		expect(requests.filter(params => params.url.includes('max-keys')).every(params => params.headers?.Authorization && params.url.startsWith(origin))).toBe(true);
	});
	it('孤儿列举 403 或解锁取消仍显示已完成主报告', async () => {
		const encrypted = await encryptSecret('key', 'pass', 'primary');
		for (const unlock of [false, true]) {
			const env = createEnv({ ...CONFIGURED, encryptSecretKey: true, secretKey: '', secretKeyEncrypted: encrypted }); await env.plugin.onload();
			env.contents.set(makeFile('n.md'), `![a](${origin}/a.png)`);
			vi.mocked(requestOrphanCheck).mockResolvedValueOnce(true); vi.mocked(requestMasterPassword).mockResolvedValueOnce(unlock ? { password: 'pass', confirmation: '', oldPassword: '' } : null);
			request.mockImplementation(async params => reply(typeof params !== 'string' && params.url.includes('max-keys') ? 403 : 200));
			await command(env);
			const report = vi.mocked(showLinkCheckReport).mock.calls.at(-1)![1] as string;
			expect(report).toContain('HTTP 200：1'); expect(report).toContain(unlock ? '缺少 ListBucket/ListObjects 权限' : '密钥未解锁');
		}
	});
	it('运行中重复命令不重叠；卸载取消并禁止新 GET 或报告', async () => {
		const env = createEnv({ bucket: 'b-125', region: 'ap-guangzhou' }); await env.plugin.onload();
		env.contents.set(makeFile('n.md'), `![a](${origin}/a.png)\n![b](${origin}/b.png)`);
		const entered = deferred(), release = deferred();
		request.mockImplementation(async () => { entered.resolve(); await release.promise; return reply(403); });
		const running = command(env); await entered.promise; await command(env); expect(Notice.messages).toContain('已有 COS 链接体检正在运行');
		env.plugin.onunload(); release.resolve(); await running;
		expect(request.mock.calls.every(([params]) => typeof params !== 'string' && params.method === 'HEAD')).toBe(true);
		expect(showLinkCheckReport).not.toHaveBeenCalled();
	});
});
