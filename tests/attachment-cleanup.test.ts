import { describe, expect, it } from 'vitest';
import { md5ArrayBuffer } from '../src/hash';
import { AttachmentCleanup } from '../src/attachment-cleanup';
import { resolveLocalAttachment, classifyAttachment } from '../src/attachment-resolver';
import type { App } from 'obsidian';
import { editableView } from './helpers/editor';
import { makeFile } from './helpers/env';
import { syncEnv } from './helpers/sync';

describe('FR-06 cleanup eligibility and strategies', () => {
	it.each(['off', 'trash', 'permanent'] as const)('%s 删除模式', async mode => {
		const env = syncEnv({ deleteLocalAfterUpload: mode !== 'off', deleteMode: mode === 'permanent' ? 'permanent' : 'trash' });
		await env.service.run(env.note, { permanentConfirmed: true });
		expect(env.app.fileManager.trashFile).toHaveBeenCalledTimes(mode === 'trash' ? 1 : 0);
		expect(env.app.vault.delete).toHaveBeenCalledTimes(mode === 'permanent' ? 1 : 0);
		if (mode === 'permanent') expect(env.app.vault.delete).toHaveBeenCalledWith(env.pic, true);
	});
	it('导入 permanent 未确认时不删', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true, deleteMode: 'permanent' });
		const result = await env.service.run(env.note); expect(result.uploadedCount).toBe(1);
		expect(env.app.vault.delete).not.toHaveBeenCalled(); expect(result.failures.some(f => f.reason.includes('未确认'))).toBe(true);
	});
	it.each(['md', 'MD'])('%s 永不上传/删除，即使白名单允许', async extension => {
		const env = syncEnv({ deleteLocalAfterUpload: true, enableFileUpload: true, allowedFileExtensions: 'md' });
		const file = makeFile(`notes/other.${extension}`); env.files.push(file); env.contents.set(env.note, `![[${file.path}]]`);
		expect(classifyAttachment(file)).toBe('note'); await env.service.run(env.note);
		expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('篇内重复引用只删一次，部分失败只删已成功源', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const bad = makeFile('assets/bad.png'); env.files.push(bad);
		env.contents.set(env.note, '![[assets/pic.png]] ![[assets/bad.png]] ![[assets/pic.png]]');
		const original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation((file, note, options) => file.name === 'bad.png' ? Promise.reject(new Error('verify failed')) : original(file, note, options));
		const result = await env.service.run(env.note);
		expect(result).toMatchObject({ uploadedCount: 2, failedCount: 1 }); expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(env.pic);
		expect(env.contents.get(env.note)).toContain('![[assets/bad.png]]');
	});
	it.each(['Archive/other.md', 'other-backup.md'])('剩余引用来自 %s 也必须保留', async path => {
		const env = syncEnv({ deleteLocalAfterUpload: true, excludedFolders: 'Archive' }); const other = makeFile(path); env.files.push(other); env.contents.set(other, '![[assets/pic.png]]');
		const result = await env.service.run(env.note); expect(result.uploadedCount).toBe(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		expect(result.failures).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'delete', reason: '仍有本地引用，未删除' })]));
	});
	it('其它笔记未保存的编辑器引用也保护附件', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const other = makeFile('other.md'); env.files.push(other);
		editableView(env, other, '![[assets/pic.png]]'); env.contents.set(other, '磁盘没有引用');
		await env.service.run(env.note); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('源文件变化保留新版本，不能拿处理后 MD5 当原文件摘要', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation(async (...args) => { const result = await original(...args); env.bytes.set(env.pic.path, new TextEncoder().encode('new').buffer); return result; });
		const result = await env.service.run(env.note); expect(result.uploadedCount).toBe(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		expect(result.failures[0].reason).toContain('内容已变化');
	});
	it('跳过校验允许改链但不具备删除资格', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true, verifyAfterUpload: false }); const original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation(async (...args) => ({ ...await original(...args), verification: 'skipped' } as never));
		expect((await env.service.run(env.note)).uploadedCount).toBe(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('扫描失败或扫描期间库变化保留文件', async () => {
		for (const mode of ['fail', 'change']) {
			const env = syncEnv({ deleteLocalAfterUpload: true }); const cleanup = env.service.newCleanup(); env.contents.set(env.note, 'no refs');
			cleanup.collect({ file: env.pic, sourceMd5: await md5ArrayBuffer(env.bytes.get(env.pic.path)!) });
			if (mode === 'fail') env.app.vault.read.mockRejectedValueOnce(new Error('read failed'));
			else env.app.vault.read.mockImplementationOnce(async () => { env.changeRevision(); return 'no refs'; });
			expect(await cleanup.flush(env.plugin.settings)).toHaveLength(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		}
	});
	it('删除失败是清理警告，不回滚已提交链接；已不存在幂等', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); env.app.fileManager.trashFile.mockRejectedValueOnce(new Error('locked'));
		const result = await env.service.run(env.note); expect(result.uploadedCount).toBe(1); expect(result.failures[0].stage).toBe('delete');
		env.files.splice(env.files.indexOf(env.pic), 1);
		const cleanup = env.service.newCleanup(); cleanup.collect({ file: env.pic, sourceMd5: 'hash' }); expect(await cleanup.flush(env.plugin.settings)).toEqual([]);
	});
	it('源 MD5 使用原图，上传返回不同处理后摘要仍安全清理', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); await env.service.run(env.note); expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(env.pic);
	});
	it('无关笔记含 HTML 标签不阻断清理；文本含目标文件名时仍保守保留', async () => {
		const unrelated = makeFile('notes/formatting.md');
		let env = syncEnv({ deleteLocalAfterUpload: true }); env.files.push(unrelated); env.contents.set(unrelated, '<font color="red">仅样式标签，无附件</font>');
		await env.service.run(env.note); expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(env.pic);
		const referencing = makeFile('notes/html-ref.md');
		env = syncEnv({ deleteLocalAfterUpload: true }); env.files.push(referencing); env.contents.set(referencing, '<img src="assets/pic.png">');
		const result = await env.service.run(env.note); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		expect(result.failures.some(f => f.reason === '引用语法无法完整解析，保留附件')).toBe(true);
	});
});
describe('directory identity and ambiguity', () => {
	it('含目录缺失时拒绝另处同名文件，即使 metadata 返回宽松匹配', () => {
		const env = syncEnv(); env.app.metadataCache.getFirstLinkpathDest.mockReturnValue(env.pic);
		expect(resolveLocalAttachment(env.app as unknown as App, 'missing/pic.png', env.note)).toBeNull();
	});
	it('无目录单文件名回退必须唯一；编码一次且锚点正确', () => {
		const env = syncEnv(); expect(resolveLocalAttachment(env.app as unknown as App, 'pic.png', env.note)).toBe(env.pic);
		env.files.push(makeFile('other/pic.png')); expect(resolveLocalAttachment(env.app as unknown as App, 'pic.png', env.note)).toBeNull();
		// Obsidian Markdown 元数据按 decodeURI 解码，保留 %23 的字面值。
		const special = makeFile('assets/a%20b%231.png'); env.files.push(special);
		expect(resolveLocalAttachment(env.app as unknown as App, 'assets/a%2520b%231.png#anchor', env.note)).toBe(special);
	});
});

describe('protected rollback and relative resolution', () => {
	it('新建 .MD 暂存回滚也禁止删除', async () => {
		const env = syncEnv(); const file = makeFile('new.MD'); env.files.push(file);
		const failures = await env.service.newCleanup().rollback([{ file, md5: 'hash' }]); expect(failures[0].code).toBe('STAGED_RETAINED'); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('笔记相对 ../assets 路径可解析，不能越出库根', () => {
		const env = syncEnv(); expect(resolveLocalAttachment(env.app as unknown as App, '../assets/pic.png', env.note)).toBe(env.pic); expect(resolveLocalAttachment(env.app as unknown as App, '../../../assets/pic.png', env.note)).toBeNull();
	});
});
