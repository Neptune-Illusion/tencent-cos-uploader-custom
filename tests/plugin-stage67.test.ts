import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIGURED, createEnv, makeFile } from './helpers/env';
import { editableView } from './helpers/editor';
import { deferred, syncEnv } from './helpers/sync';
import { previewBatch, showBatchReport, confirmOperation } from './mocks/modal';
import { NoteCommitError } from '../src/note-sync-service';
import { TencentCosUploader as FakeUploader } from './mocks/uploader';
import { Notice } from './mocks/obsidian';

vi.mock('../src/uploader', () => import('./mocks/uploader'));
vi.mock('../src/modal', () => import('./mocks/modal'));
vi.mock('../src/image-resizer', () => import('./mocks/image-resizer'));

const command = (env: ReturnType<typeof createEnv>, id = 'sync-all-vault-attachments-to-cos') => env.pluginMocks.addCommand.mock.calls.find(([item]) => item.id === id)![0].callback();
beforeEach(() => { Notice.reset(); FakeUploader.reset(); vi.mocked(confirmOperation).mockResolvedValue(true); vi.mocked(previewBatch).mockImplementation(async () => 'start'); });

describe('旧入口统一服务和安全规则', () => {
	it('指定子目录 wiki 端到端：中文/MD5/括号/逗号/别名/宽度，代码同文不改，正确源才删除', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); env.plugin.uploader = env.uploader as never;
		const file = makeFile('_resources/子目录/图(1),版本（2）_MD5.jpg'); env.files.push(file); env.bytes.set(file.path, new ArrayBuffer(5));
		const wiki = `![[${file.path}|300]]`; env.contents.set(env.note, `前 ${wiki}\n\`${wiki}\` 后`);
		const result = await env.internals.syncNoteAttachments(env.note);
		expect(result.uploadedCount).toBe(1); expect(env.contents.get(env.note)).toContain('![图(1),版本（2）_MD5*300]');
		expect(env.contents.get(env.note)).toContain(`\`${wiki}\``); expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(file);
	});
	it.each(['editor-paste', 'editor-drop'])('%s 被文件夹或未保存标签排除时不 preventDefault', async eventName => {
		for (const settings of [{ excludedFolders: 'notes' }, { excludedTags: 'private' }]) {
			const env = createEnv({ ...CONFIGURED, ...settings }); await env.plugin.onload(); const uploader = env.useFakeUploader(); const note = makeFile('notes/n.md');
			const { editor, view } = editableView(env, note, '#private'); const file = new File(['x'], 'a.png', { type: 'image/png' });
			const event = { defaultPrevented: false, clipboardData: { files: [file] }, dataTransfer: { files: [file] }, preventDefault: vi.fn(), stopPropagation: vi.fn() };
			env.handler<(event: unknown, editor: unknown, info: unknown) => void>(eventName)(event, editor, view);
			expect(event.preventDefault).not.toHaveBeenCalled(); expect(uploader.uploadFile).not.toHaveBeenCalled();
		}
	});
	it('右键与选区遇排除提示，零附件读/请求/写入', async () => {
		const env = createEnv({ ...CONFIGURED, excludedTags: 'private' }); await env.plugin.onload(); const uploader = env.useFakeUploader(); const note = makeFile('n.md');
		const text = '![[pic.png]]\n#private'; const { editor, view } = editableView(env, note, text, { start: 0, end: 12 });
		await env.collectMenuItems('file-menu', note)[0].click(); await env.collectMenuItems('editor-menu', editor, view)[0].click();
		expect(Notice.messages).toContain('该笔记被排除规则跳过'); expect(env.app.vault.readBinary).not.toHaveBeenCalled(); expect(uploader.uploadFile).not.toHaveBeenCalled(); expect(editor.transaction).not.toHaveBeenCalled();
	});
	it('选区外保留，选区中成功引用一次提交；剩余相同源引用阻止删除', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const text = '![[assets/pic.png]]\n![[assets/pic.png]]';
		const { editor, view } = editableView(env, env.note, text, { start: 0, end: 19 });
		const selected = editor.getSelection();
		const result = await env.service.run(env.note, { binding: view as never, range: { start: 0, end: 19, text: selected, guard: () => undefined } });
		expect(result.uploadedCount).toBe(1); expect(editor.getValue()).toBe('![pic](https://cos/pic.png)\n![[assets/pic.png]]'); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('选区上传在途后选区移动，同文也拒绝替换', async () => {
		const env = createEnv(CONFIGURED); await env.plugin.onload(); const uploader = env.useFakeUploader(); const note = makeFile('n.md'), pic = makeFile('a.png');
		env.app.vault.getFiles.mockReturnValue([note, pic]); const text = '![[a.png]] ![[a.png]]'; const { editor, view } = editableView(env, note, text, { start: 0, end: 10 });
		const entered = deferred(), release = deferred(), original = uploader.uploadFile.getMockImplementation()!;
		uploader.uploadFile.mockImplementation(async (...args) => { entered.resolve(); await release.promise; return original(...args); });
		const running = env.collectMenuItems('editor-menu', editor, view)[0].click(); await entered.promise; editor.setSelection(11, 21); release.resolve(); await running;
		expect(editor.transaction).not.toHaveBeenCalled(); expect(editor.getValue()).toBe(text); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('下载创建事件异步到达时仍被抑制，不反向上传', async () => {
		vi.useFakeTimers();
		try {
			const env = createEnv(CONFIGURED); await env.plugin.onload(); const uploader = env.useFakeUploader(), note = makeFile('n.md');
			env.app.workspace.getActiveFile.mockReturnValue(note); env.contents.set(note, '![a](https://cos/a.png)');
			env.app.vault.createBinary.mockImplementation(async path => { const file = makeFile(path); window.setTimeout(() => env.handler<(file: unknown) => void>('vault:create')(file), 100); return file; });
			await env.internals.downloadCosAttachmentsInNote(note); await vi.advanceTimersByTimeAsync(1500);
			expect(uploader.uploadFile).not.toHaveBeenCalled(); expect(env.contents.get(note)).toBe('![[attachments/a.png]]');
		} finally { vi.useRealTimers(); }
	});
	it('create 调度绑定原笔记，延迟期间切换活动文件不会串写', async () => {
		vi.useFakeTimers();
		try {
			const env = createEnv(CONFIGURED); await env.plugin.onload(); env.useFakeUploader(); const a = makeFile('a.md'), b = makeFile('b.md'), pic = makeFile('pic.png');
			env.app.vault.getFiles.mockReturnValue([a, b, pic]); env.contents.set(a, '![[pic.png]]'); env.contents.set(b, '![[pic.png]]'); env.app.workspace.getActiveFile.mockReturnValue(a);
			env.handler<(file: unknown) => void>('vault:create')(pic); env.app.workspace.getActiveFile.mockReturnValue(b); await vi.advanceTimersByTimeAsync(500);
			expect(env.contents.get(a)).toBe('![pic](https://cos/pic.png)'); expect(env.contents.get(b)).toBe('![[pic.png]]');
		} finally { vi.useRealTimers(); }
	});
});
describe('batch command preview flow', () => {
	it.each(['preview', 'cancel'] as const)('%s 零上传/写入/删除，保留两个旧命令 id', async choice => {
		const env = createEnv({ ...CONFIGURED, deleteLocalAfterUpload: true }); await env.plugin.onload(); const uploader = env.useFakeUploader(), note = makeFile('n.md'), pic = makeFile('a.png');
		env.contents.set(note, '![[a.png]]'); env.app.vault.getFiles.mockReturnValue([note, pic]); vi.mocked(previewBatch).mockResolvedValueOnce(choice);
		vi.mocked(showBatchReport).mockClear();
		await command(env); expect(uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.app.vault.createBinary).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		// 仅预演只弹 Notice，不再叠加一个内容相同的报告弹窗；取消则静默结束
		if (choice === 'preview') expect(Notice.messages).toEqual(['批量预演完成：未执行任何操作']);
		else expect(Notice.messages).toEqual([]);
		expect(showBatchReport).not.toHaveBeenCalled();
		expect(env.pluginMocks.addCommand.mock.calls.map(([item]) => item.id)).toEqual(['sync-all-vault-attachments-to-cos', 'download-all-cos-attachments-to-vault', 'check-cos-links', 'upload-current-note-images-to-cos']);
	});
	it('预演和执行使用同一设置快照，弹窗期间设置改变不偷偷开启删除', async () => {
		const env = createEnv(CONFIGURED); await env.plugin.onload(); env.useFakeUploader(); const note = makeFile('n.md'), pic = makeFile('a.png'); env.contents.set(note, '![[a.png]]'); env.app.vault.getFiles.mockReturnValue([note, pic]);
		vi.mocked(previewBatch).mockImplementationOnce(async (_app, text) => { expect(text).toContain('不删除本地附件'); env.plugin.settings.deleteLocalAfterUpload = true; env.plugin.settings.deleteMode = 'permanent'; return 'start'; });
		await command(env); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled(); expect(env.app.vault.delete).not.toHaveBeenCalled();
	});
	it('解锁/预演期间重复启动提示已有任务；取消与完成后可再运行', async () => {
		const env = createEnv(CONFIGURED); await env.plugin.onload(); env.useFakeUploader(); const entered = deferred(), release = deferred();
		vi.mocked(previewBatch).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return 'cancel'; });
		const first = command(env); await entered.promise; await command(env); expect(Notice.messages).toContain('已有批量任务正在运行，请在进度窗口查看或取消'); release.resolve(); await first; await command(env);
		// 全部成功的批量任务只弹 Notice 汇总，不再额外弹出报告窗口
		expect(Notice.messages.some(message => message.startsWith('批量附件同步完成'))).toBe(true);
		expect(showBatchReport).not.toHaveBeenCalled();
	});
});
describe('download staging and conflicts', () => {
	it('两条签名 URL 指向同对象只下载一次', async () => {
		const env = syncEnv(); env.contents.set(env.note, '![a](https://cos/a.png?sig=1) ![b](https://cos/a.png?sig=2)');
		const result = await env.service.run(env.note, { direction: 'download' }); expect(result.downloadedCount).toBe(2); expect(env.uploader.downloadObject).toHaveBeenCalledTimes(1); expect(env.app.vault.process).toHaveBeenCalledTimes(1);
	});
	it('创建路径冲突不覆盖、不删除现有文件，保留原文', async () => {
		const env = syncEnv(); env.contents.set(env.note, '![a](https://cos/a.png)'); env.app.fileManager.getAvailablePathForAttachment.mockResolvedValueOnce(env.pic.path);
		const result = await env.service.run(env.note, { direction: 'download' }); expect(result.failedCount).toBe(1); expect(env.app.vault.createBinary).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('创建后提交冲突，仅回滚本次新建且未改变、无人引用的暂存附件', async () => {
		const env = syncEnv(); env.contents.set(env.note, '![a](https://cos/a.png)'); const original = env.app.vault.createBinary.getMockImplementation()!;
		env.app.vault.createBinary.mockImplementation(async (...args) => { const file = await original(...args); env.contents.set(env.note, 'user changed'); return file; });
		await expect(env.service.run(env.note, { direction: 'download' })).rejects.toBeInstanceOf(NoteCommitError);
		expect(env.contents.get(env.note)).toBe('user changed'); expect(env.app.fileManager.trashFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'attachments/a.png' }));
	});
	it('回滚时暂存被别处引用或已改动则保留并报告路径', async () => {
		const env = syncEnv(); env.contents.set(env.note, '![a](https://cos/a.png)'); const original = env.app.vault.createBinary.getMockImplementation()!;
		env.app.vault.createBinary.mockImplementation(async (...args) => { const file = await original(...args); env.contents.set(env.note, `![[${file.path}]] user changed`); return file; });
		let failure: NoteCommitError | undefined; try { await env.service.run(env.note, { direction: 'download' }); } catch (error) { failure = error as NoteCommitError; }
		expect(failure?.result.failures.some(f => f.code === 'STAGED_RETAINED' && f.raw === 'attachments/a.png')).toBe(true); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
});

describe('readonly encrypted dry run', () => {
	it('解锁做仅预演时，不触发暂缓的 create 自动上传', async () => {
		const { encryptSecret } = await import('../src/secret-crypto'); const { requestMasterPassword } = await import('./mocks/modal');
		const envelope = await encryptSecret('key', 'pass', 'primary'); const env = createEnv({ ...CONFIGURED, encryptSecretKey: true, secretKey: '', secretKeyEncrypted: envelope });
		await env.plugin.onload(); const note = makeFile('n.md'), pic = makeFile('a.png'); env.contents.set(note, '![[a.png]]'); env.app.vault.getFiles.mockReturnValue([note, pic]); env.app.workspace.getActiveFile.mockReturnValue(note);
		env.handler<(file: unknown) => void>('vault:create')(pic); vi.mocked(requestMasterPassword).mockResolvedValueOnce({ password: 'pass', oldPassword: '', confirmation: '' }); vi.mocked(previewBatch).mockResolvedValueOnce('preview');
		await command(env); expect(FakeUploader.instances.every(instance => instance.uploadFile.mock.calls.length === 0)).toBe(true); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.app.vault.createBinary).not.toHaveBeenCalled();
	});
});

describe('permanent operation confirmations', () => {
	it('导入永久模式单篇取消不传输；确认后仅永久删除已落盘源文件', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true, deleteMode: 'permanent' }); env.plugin.uploader = env.uploader as never;
		vi.mocked(confirmOperation).mockResolvedValueOnce(false); await env.internals.syncNoteAttachments(env.note); expect(env.uploader.uploadFile).not.toHaveBeenCalled();
		await env.internals.syncNoteAttachments(env.note); expect(env.app.vault.delete).toHaveBeenCalledExactlyOnceWith(env.pic, true); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('确认期间设置从永久变 trash，取消仍阻止原操作执行', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true, deleteMode: 'permanent' }); env.plugin.uploader = env.uploader as never;
		vi.mocked(confirmOperation).mockImplementationOnce(async () => { env.plugin.settings.deleteMode = 'trash'; return false; });
		await env.internals.syncNoteAttachments(env.note); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.delete).not.toHaveBeenCalled();
	});
});
