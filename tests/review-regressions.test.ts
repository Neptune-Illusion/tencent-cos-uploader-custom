import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, TFile } from 'obsidian';
import { extractAttachmentLinks, scanAttachmentReferences } from '../src/attachment-links';
import { NoteCommitError, NoteSyncService } from '../src/note-sync-service';
import type { TencentCosUploader } from '../src/uploader';
import { resolveLocalAttachment } from '../src/attachment-resolver';
import { TencentCosSettingTab } from '../src/settings';
import { CredentialVault } from '../src/credential-vault';
import { SettingsStore } from '../src/settings-store';
import { createEnv, CONFIGURED, makeFile } from './helpers/env';
import { deferred, syncEnv } from './helpers/sync';
import { editableView } from './helpers/editor';
import { Notice, Setting } from './mocks/obsidian';
import { requestMasterPassword } from './mocks/modal';

vi.mock('../src/modal', () => import('./mocks/modal'));
vi.mock('../src/uploader', () => import('./mocks/uploader'));

beforeEach(() => { Notice.reset(); Setting.instances = []; vi.spyOn(console, 'error').mockImplementation(() => undefined); });

const protectedTexts = [
	'[![pic](assets/pic.png)](https://example.com)',
	'[![pic](assets/pic\\.png)](https://example.com)',
	'[![pic](assets/pic&#46;png)](https://example.com)',
	'![pic](<assets/pic&#x2e;png>)',
	'![pic][shared]\n[shared]: assets/pic\\.png',
	'![shared][]\n[shared]: <assets/pic&#46;png> "title"',
	'![pic](assets/pic&unknown;png)',
	'![pic](assets/pic&#x110000;png)',
	'![pic][shared]\n[shared]: assets/pic.png',
	'![shared][]\n[shared]: <assets/pic.png> "title"',
	'![shared]\n[shared]: assets/pic.png',
	'<img src="assets/pic.png">',
	'[<img src="assets/pic.png">](https://example.com)',
	'![pic](assets/bad%path.png)',
	'![pic][unresolved]',
];

describe('B1 conservative attachment protection', () => {
	it.each(['trash', 'permanent'] as const)('%s 跨篇/排除笔记/未保存视图的嵌套及引用式图片仍保护源文件', async deleteMode => {
		for (const text of protectedTexts) for (const unsaved of [false, true]) {
			const env = syncEnv({ deleteLocalAfterUpload: true, deleteMode, excludedFolders: 'Archive' });
			const other = makeFile('Archive/other.md'); env.files.push(other); env.contents.set(other, text);
			if (unsaved) { editableView(env, other, text); env.contents.set(other, 'old disk text'); }
			Object.assign(env.app.metadataCache, { resolvedLinks: {} });
			const result = await env.service.run(env.note, { permanentConfirmed: true });
			expect(result.uploadedCount).toBe(1); expect(result.failures.some(f => f.stage === 'delete')).toBe(true);
			expect(env.app.fileManager.trashFile).not.toHaveBeenCalled(); expect(env.app.vault.delete).not.toHaveBeenCalled();
		}
	});
	it.each(['assets/pic\\.png', 'assets/pic&#46;png', 'assets/pic&#x2e;png', 'assets/pic&unknown;png'])('下载提交冲突，未保存的 %s 引用与滞后元数据仍保护暂存文件', async destination => {
		const env = syncEnv(); env.contents.set(env.note, '![pic](https://cos/pic.png)');
		const other = makeFile('Archive/other.md');
		const view = editableView(env, other, 'old disk');
		Object.assign(env.app.metadataCache, { resolvedLinks: {} });
		// 暂存目标为另一个路径，不能依赖同名兜底。
		env.app.fileManager.getAvailablePathForAttachment.mockResolvedValue('staged/pic.png');
		const create = env.app.vault.createBinary.getMockImplementation()!;
		env.app.vault.createBinary.mockImplementation(async (...args) => {
			const file = await create(...args); env.contents.set(env.note, 'user changed');
			view.editor.setValue(`[![pic](${destination.replace('assets/', 'staged/')})](https://example.com)`); return file;
		});
		try { await env.service.run(env.note, { direction: 'download' }); throw new Error('expected conflict'); }
		catch (error) { if (!(error instanceof NoteCommitError)) throw error; expect(error.result.failures.some(f => f.code === 'STAGED_RETAINED')).toBe(true); }
		expect(env.app.fileManager.trashFile).not.toHaveBeenCalled(); expect(env.app.vault.delete).not.toHaveBeenCalled();
	});
	it.each(protectedTexts)('暂存下载发生提交冲突时保留被保护的附件：%s', async text => {
		const env = syncEnv(); env.contents.set(env.note, '![pic](https://cos/pic.png)');
		env.app.fileManager.getAvailablePathForAttachment.mockResolvedValue(env.pic.path.replace('pic.png', 'new.png'));
		const create = env.app.vault.createBinary.getMockImplementation()!;
		env.app.vault.createBinary.mockImplementation(async (...args) => {
			const file = await create(...args); env.contents.set(env.note, 'user changed');
			env.contents.set(makeFile('Archive/other.md'), text.replaceAll('assets/pic', file.path.slice(0, -4))); return file;
		});
		try { await env.service.run(env.note, { direction: 'download' }); throw new Error('expected conflict'); }
		catch (error) { if (!(error instanceof NoteCommitError)) throw error; expect(error.result.failures.some(f => f.code === 'STAGED_RETAINED')).toBe(true); }
		expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('元数据解析出的引用也是保留依据', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const other = makeFile('other.md'); env.contents.set(other, 'custom syntax');
		Object.assign(env.app.metadataCache, { resolvedLinks: { [other.path]: { [env.pic.path]: 1 } } });
		await env.service.run(env.note); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it.each(['flush', 'rollback'] as const)('%s 扫描后读取源字节期间新增未保存引用也保留附件', async action => {
		const env = syncEnv({ deleteLocalAfterUpload: true }), other = makeFile('other.md');
		const view = editableView(env, other, '无引用'); env.contents.set(env.note, 'no refs');
		const cleanup = env.service.newCleanup(), bytes = env.bytes.get(env.pic.path)!;
		const { md5ArrayBuffer } = await import('../src/hash'); const md5 = await md5ArrayBuffer(bytes);
		cleanup.collect({ file: env.pic, sourceMd5: md5 });
		env.app.vault.readBinary.mockImplementationOnce(async () => { view.editor.setValue('[![pic](assets/pic.png)](https://example.com)'); return bytes; });
		const failures = action === 'flush' ? await cleanup.flush(env.plugin.settings) : await cleanup.rollback([{ file: env.pic, md5 }]);
		expect(failures).toHaveLength(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('嵌套图片只替换内层；外层目的地及引用式定义仅作保护', async () => {
		const env = syncEnv(); const text = '[![pic](assets/pic.png)](https://example.com)'; env.contents.set(env.note, text);
		expect(extractAttachmentLinks(text).map(x => x.path)).toEqual(['assets/pic.png']);
		expect(scanAttachmentReferences(text).links.map(x => x.path)).toEqual(['assets/pic.png', 'https://example.com']);
		expect(scanAttachmentReferences('![pic][shared]\n[shared]: assets/pic.png').complete).toBe(true);
		expect(extractAttachmentLinks('![pic][shared]\n[shared]: assets/pic.png')).toEqual([]);
		expect((await env.service.run(env.note, { mode: 'images-only' })).uploadedCount).toBe(1);
		expect(env.contents.get(env.note)).toBe('[![pic](https://cos/pic.png)](https://example.com)');
	});
	it('引用式定义支持转义空格、平衡括号与标题；非法目标不声明完整', () => {
		const scan = scanAttachmentReferences('![pic][shared]\n[shared]: assets/my\\ pic(1).png "title"');
		expect(scan.complete).toBe(true); expect(scan.links[0].path).toBe('assets/my pic(1).png');
		expect(scanAttachmentReferences('![pic][shared]\n[shared]: assets/my pic.png').complete).toBe(false);
	});
});

describe('B2 refresh uses shared note transaction', () => {
	async function setup() {
		const env = syncEnv(); env.plugin.uploader = env.uploader as never;
		// 同一个插件事务也由普通/批量 NoteSyncService 使用。
		const refresh = (env.plugin as unknown as { refreshNoteImageExpiry(note: TFile): Promise<void> }).refreshNoteImageExpiry.bind(env.plugin);
		return { ...env, refresh };
	}
	it.each(['disk', 'editor', 'disk-with-editor'])('签名等待时 %s 编辑保留当前内容并报告冲突', async change => {
		const env = await setup(); const initial = '![pic](https://cos/a.png)'; env.contents.set(env.note, initial);
		const view = change === 'disk' ? undefined : editableView(env, env.note, initial);
		const entered = deferred(), release = deferred(); env.uploader.signObjectUrl.mockImplementation(async () => { entered.resolve(); await release.promise; return 'https://new/a.png'; });
		const running = env.refresh(env.note); await entered.promise;
		if (change === 'editor') view!.editor.setValue(initial + '\n用户刚写的新内容'); else env.contents.set(env.note, initial + '\n用户刚写的新内容');
		release.resolve(); await running;
		expect(change === 'editor' ? view!.editor.getValue() : env.contents.get(env.note)).toContain('用户刚写的新内容');
		expect(Notice.messages.some(x => x.includes('冲突'))).toBe(true); expect(env.app.vault.modify).not.toHaveBeenCalled(); if (view) expect(view.editor.transaction).not.toHaveBeenCalled();
	});
	it('采用未保存编辑器快照，仅替换正文位置，一次 transaction 并确认落盘', async () => {
		const env = await setup(), url = 'https://cos/a.png';
		const text = '`![code](' + url + ')`\n<!-- ![comment](' + url + ') -->\n![real](' + url + ')\n![again](' + url + ')';
		const view = editableView(env, env.note, text); env.contents.set(env.note, '旧磁盘正文');
		await env.refresh(env.note);
		expect(env.uploader.signObjectUrl).toHaveBeenCalledTimes(2); expect(view.editor.transaction).toHaveBeenCalledOnce(); expect(view.view.save).toHaveBeenCalledOnce();
		expect(env.contents.get(env.note)).toBe(text.replace('![real](' + url + ')', '![real](https://new/a.png)').replace('![again](' + url + ')', '![again](https://new/a.png)'));
	});
	it('与普通/批量共享同一笔记锁，后进入的刷新读取前次提交', async () => {
		const env = await setup(); env.contents.set(env.note, '![pic](https://cos/a.png)');
		const transaction = (env.plugin as unknown as { transaction(): typeof env.transaction }).transaction();
		const entered = deferred(), release = deferred();
		const previous = transaction.withLock(env.note, async () => { const snapshot = await transaction.snapshot(env.note); entered.resolve(); await release.promise; await transaction.commit(snapshot, [{ start: 0, end: snapshot.text.length, expectedRaw: snapshot.text, text: '![batch](https://cos/b.png)\n批量提交' }], () => undefined); });
		await entered.promise; const refreshing = env.refresh(env.note); await Promise.resolve(); expect(env.uploader.signObjectUrl).not.toHaveBeenCalled();
		release.resolve(); await Promise.all([previous, refreshing]); expect(env.uploader.signObjectUrl).toHaveBeenCalledExactlyOnceWith('b.png'); expect(env.contents.get(env.note)).toBe('![batch](https://new/b.png)\n批量提交');
	});
	it('保存失败不报告刷新完成', async () => {
		const env = await setup(); const view = editableView(env, env.note, '![pic](https://cos/a.png)'); view.view.save.mockRejectedValueOnce(new Error('disk failed'));
		await env.refresh(env.note); expect(Notice.messages).not.toContain('所有图片链接有效期已刷新'); expect(Notice.messages.some(x => x.includes('disk failed'))).toBe(true);
	});
	it('链接文字/标题中的同 URL 原样保留，嵌套图片只刷新 destination', async () => {
		const env = await setup(), url = 'https://cos/a.png';
		env.contents.set(env.note, `[![${url}](<${url}> "${url}")](https://example.com)`);
		await env.refresh(env.note);
		expect(env.contents.get(env.note)).toBe(`[![${url}](<https://new/a.png> "${url}")](https://example.com)`);
	});
	it('实际 NoteSyncService 上传与刷新交错，锁内提交不会互相覆盖', async () => {
		const env = await setup(); env.contents.set(env.note, '![[assets/pic.png]]');
		const transaction = (env.plugin as unknown as { transaction(): typeof env.transaction }).transaction();
		const service = new NoteSyncService(env.app as unknown as App, transaction, env.uploader as unknown as TencentCosUploader, env.plugin.settings, () => undefined, () => 0, () => undefined);
		const entered = deferred(), release = deferred(), upload = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation(async (...args) => { entered.resolve(); await release.promise; return upload(...args); });
		const uploading = service.run(env.note); await entered.promise; const refreshing = env.refresh(env.note); await Promise.resolve(); expect(env.uploader.signObjectUrl).not.toHaveBeenCalled();
		release.resolve(); await Promise.all([uploading, refreshing]); expect(env.contents.get(env.note)).toBe('![pic](https://new/pic.png)');
	});
});

describe('B3 downloaded link round trip', () => {
	it.each(['png', 'pdf'])('%s 完整下载→提交→按 Obsidian 解析边界定位同一文件', async extension => {
		for (const filename of ['report final', '图片', 'report)final', 'report(final', 'report%20final', 'report%final', 'report%25final', 'report+part', 'report&amp;part', 'report&period;part', 'report,part;=@$', ...(extension === 'pdf' ? ['report[1]|?'] : [])]) {
			const env = syncEnv(); env.contents.set(env.note, `[资源](https://cos/${encodeURIComponent(filename).replaceAll(')', '%29').replaceAll('(', '%28')}.${extension})`);
			const path = `My attachments/子目录/${filename}.${extension}`; env.app.fileManager.getAvailablePathForAttachment.mockResolvedValue(path);
			env.files.push(makeFile(`elsewhere/${filename}.${extension}`));
			env.app.metadataCache.fileToLinktext.mockReturnValue(`${filename}.${extension}`);
			const result = await env.service.run(env.note, { direction: 'download' }); expect(result.downloadedCount).toBe(1);
			const parsed = extractAttachmentLinks(env.contents.get(env.note)!); expect(parsed).toHaveLength(1);
			const saved = env.files.find(file => file.path === path)!; expect(saved).toBeDefined();
			// 独立于插件 resolver 的解析边界：Obsidian wiki 保留百分号字面值，
			// Markdown destination 解实体后按 decodeURI 解码。先检查原始提交语法，再精确查库路径。
			const committed = env.contents.get(env.note)!;
			const target = extension === 'png'
				? /^!\[\[([^|]+)\]\]$/.exec(committed)![1]
				: decodeURI(/^\[资源\]\(([^)]+)\)$/.exec(committed)![1].replace(/&amp;/g, '&'));
			expect(target).toBe(path); expect(env.app.vault.getAbstractFileByPath(target)).toBe(saved);
			expect(resolveLocalAttachment(env.app as unknown as App, parsed[0].path, env.note, parsed[0].syntax)).toBe(saved);
		}
	});
	it.each(['png', 'pdf'])('%s 创建前净化 #，而不是通过编码隐藏锚点', async extension => {
		const env = syncEnv(); env.contents.set(env.note, `![pic](https://cos/report%23part.${extension})`);
		env.app.fileManager.getAvailablePathForAttachment.mockImplementation(async name => `My attachments/${name}`);
		expect(await env.service.run(env.note, { direction: 'download' })).toMatchObject({ downloadedCount: 1, failedCount: 0 });
		expect(env.app.vault.createBinary.mock.calls[0][0]).toBe(`My attachments/report-part.${extension}`);
	});
	it.each(['pic#part.png', '图[1].png', 'pic^block.png', 'pic|alias.png'])('创建图片前净化 wiki 分隔符：%s', async filename => {
		const env = syncEnv(); env.contents.set(env.note, `![pic](https://cos/${encodeURIComponent(filename)})`);
		env.app.fileManager.getAvailablePathForAttachment.mockImplementation(async name => `My attachments/${name}`);
		const result = await env.service.run(env.note, { direction: 'download' });
		expect(result).toMatchObject({ downloadedCount: 1, failedCount: 0 });
		const path = env.app.vault.createBinary.mock.calls[0][0];
		expect(path).not.toMatch(/[#[\]|^]/); expect(env.contents.get(env.note)).toBe(`![[${path}]]`);
	});
	it.each(['images#section/pic.png', 'images[1]/pic.png', 'images|alias/pic.png', 'images\n/pic.png', 'images^block/pic.png'])('目录无法安全表达时创建前失败并保留原文：%s', async path => {
		const env = syncEnv(), original = '![pic](https://cos/pic.png)'; env.contents.set(env.note, original);
		env.app.fileManager.getAvailablePathForAttachment.mockResolvedValue(path);
		expect(await env.service.run(env.note, { direction: 'download' })).toMatchObject({ downloadedCount: 0, failedCount: 1 });
		expect(env.app.vault.createBinary).not.toHaveBeenCalled(); expect(env.marked.size).toBe(0); expect(env.contents.get(env.note)).toBe(original);
	});
});

describe('B5 encrypted backup UI and storage transaction', () => {
	async function setup() {
		const env = createEnv(CONFIGURED); await env.plugin.loadSettings();
		const store = (env.plugin as unknown as { settingsStore: SettingsStore }).settingsStore;
		const vault = (env.plugin as unknown as { credentialVault: CredentialVault }).credentialVault;
		await vault.setMasterPassword('pass', 'pass'); Object.assign(env.plugin.settings, store.value); await vault.ensureUnlocked(async () => 'pass');
		const uploader = env.useFakeUploader(); const tab = new TencentCosSettingTab(env.app as never, env.plugin); tab.display();
		const id = Setting.instances.find(x => x.name === '备份 Secret Id')!, key = Setting.instances.find(x => x.name === '备份 Secret Key')!;
		await id.text!.changeHandler!('backup-id'); await key.text!.changeHandler!('new-backup-key');
		expect(key.text!.inputEl.type).toBe('password'); expect(store.value.backupSecretId).toBe(''); expect(env.plugin.uploader).toBe(uploader);
		return { ...env, store, vault, uploader, key };
	}
	it('从加密复用模式新增账号，落盘全成功后才切换；重启仍可解锁主备账号', async () => {
		const env = await setup(); const entered = deferred(), release = deferred();
		env.pluginMocks.saveData.mockImplementationOnce(async data => { expect(JSON.stringify(data)).not.toContain('new-backup-key'); entered.resolve(); await release.promise; });
		vi.mocked(requestMasterPassword).mockResolvedValueOnce({ password: 'pass', confirmation: '', oldPassword: '' });
		const running = env.key.button!.clickHandler!(); await entered.promise;
		expect(env.store.value.backupSecretId).toBe(''); expect(env.plugin.settings.backupSecretId).toBe(''); expect(env.plugin.uploader).toBe(env.uploader); expect(env.vault.state).toBe('unlocked');
		release.resolve(); await running;
		expect(env.plugin.settings).toMatchObject({ backupSecretId: 'backup-id', backupSecretKey: '', secretKey: '' }); expect(env.plugin.uploader).toBeNull(); expect(env.vault.state).toBe('locked');
		const restarted = new CredentialVault(new SettingsStore(env.store.value, async () => undefined)); await restarted.ensureUnlocked(async () => 'pass');
		expect(restarted.getCredentials('backup')).toEqual({ secretId: 'backup-id', secretKey: 'new-backup-key' }); expect(restarted.getCredentials('primary')).toEqual({ secretId: 'id', secretKey: 'key' });
	});
	it.each(['wrong-password', 'encrypt-failure', 'write-failure', 'cancel'])('%s 完整保留旧存储、会话与上传器，且可重试', async failure => {
		const env = await setup(), before = env.store.value; env.pluginMocks.saveData.mockClear();
		vi.mocked(requestMasterPassword).mockResolvedValueOnce(failure === 'cancel' ? null : { password: failure === 'wrong-password' ? 'wrong' : 'pass', confirmation: '', oldPassword: '' });
		if (failure === 'write-failure') env.pluginMocks.saveData.mockRejectedValueOnce(new Error('disk failed'));
		if (failure === 'encrypt-failure') vi.spyOn(crypto, 'getRandomValues').mockImplementationOnce(() => { throw new Error('random failed'); });
		try { await env.key.button!.clickHandler!(); } finally { vi.restoreAllMocks(); }
		expect(env.store.value).toEqual(before); expect(env.plugin.settings).toEqual(before); expect(env.plugin.uploader).toBe(env.uploader); expect(env.vault.state).toBe('unlocked'); expect(env.vault.getCredentials('backup')).toEqual(env.vault.getCredentials());
		if (failure !== 'write-failure') expect(env.pluginMocks.saveData).not.toHaveBeenCalled();
		vi.mocked(requestMasterPassword).mockResolvedValueOnce({ password: 'pass', confirmation: '', oldPassword: '' }); await env.plugin.updateBackupCredentials('retry-id', 'retry-key');
		expect(env.store.value.backupSecretId).toBe('retry-id');
	});
	it('独立账号替换及原子清空恢复复用；半对输入拒绝', async () => {
		const env = await setup(); await env.vault.updateBackupCredentials('backup-id', 'backup-key', 'pass'); await env.vault.ensureUnlocked(async () => 'pass');
		const before = env.store.value; await expect(env.vault.updateBackupCredentials('other-id', '', 'pass')).rejects.toThrow('同时填写'); expect(env.store.value).toEqual(before);
		await env.vault.updateBackupCredentials('other-id', 'other-key', 'pass'); await env.vault.ensureUnlocked(async () => 'pass'); expect(env.vault.getCredentials('backup').secretId).toBe('other-id');
		await env.vault.updateBackupCredentials('', '', 'pass'); await env.vault.ensureUnlocked(async () => 'pass'); expect(env.store.value.backupSecretKeyEncrypted).toBeNull(); expect(env.vault.getCredentials('backup')).toEqual(env.vault.getCredentials());
	});
});
