import { describe, expect, it } from 'vitest';
import { applyReplacements, extractAttachmentLinks } from '../src/attachment-links';
import { editableView } from './helpers/editor';
import { deferred, syncEnv } from './helpers/sync';
import { makeFile } from './helpers/env';

describe('positioned parsing and safe replacements', () => {
	it('源码顺序、复杂 wiki 与 Markdown 平衡括号/转义/标题/空格', () => {
		const text = '[pdf](<dir/my file(1).pdf> "title")\n![[目录/中文（版本）,图(1).png|300]] ![a](a(b).png) ![b](c\\(1\\).png)';
		const links = extractAttachmentLinks(text);
		expect(links.map(x => x.path)).toEqual(['dir/my file(1).pdf', '目录/中文（版本）,图(1).png', 'a(b).png', 'c(1).png']);
		for (const link of links) expect(text.slice(link.start, link.end)).toBe(link.raw);
		expect(links.map(x => x.line)).toEqual([1, 2, 2, 2]);
	});
	it('跳过代码块、行内代码、HTML 注释和未关闭代码块', () => {
		const text = '`![[a.png]]`\n```md\n![[b.png]]\n```\n<!-- ![[c.png]] -->\n![[d.png]]\n~~~\n![[e.png]]';
		expect(extractAttachmentLinks(text).map(x => x.path)).toEqual(['d.png']);
	});
	it('同文引用按偏移只替换成功项，$ 为字面内容', () => {
		const text = '![[a.png]] `![[a.png]]` ![[a.png]]';
		const links = extractAttachmentLinks(text);
		expect(applyReplacements(text, [{ ...links[1], expectedRaw: links[1].raw, text: '$&$1' }])).toBe('![[a.png]] `![[a.png]]` $&$1');
	});
	it.each([
		[{ start: 0, end: 2, expectedRaw: 'xx', text: 'a' }],
		[{ start: 0, end: 2, expectedRaw: 'ab', text: 'a' }, { start: 1, end: 3, expectedRaw: 'bc', text: 'b' }],
	].map(replacements => ({ replacements })))('原文不符或区间重叠拒绝提交', ({ replacements }) => expect(() => applyReplacements('abc', replacements)).toThrow('冲突'));
});
describe('FR-03 NoteTransaction', () => {
	it('闭合笔记使用 process 比较当前文本；变化后整篇保留', async () => {
		const env = syncEnv(); const snapshot = await env.transaction.snapshot(env.note);
		env.contents.set(env.note, '用户编辑');
		await expect(env.transaction.commit(snapshot, [{ start: 0, end: snapshot.text.length, expectedRaw: snapshot.text, text: 'new' }], () => undefined)).rejects.toThrow('冲突');
		expect(env.contents.get(env.note)).toBe('用户编辑'); expect(env.app.vault.modify).not.toHaveBeenCalled();
	});
	it('打开编辑器一次 transaction 且 save 后复读确认', async () => {
		const env = syncEnv(); const { editor, view } = editableView(env, env.note, '![[assets/pic.png]]');
		const result = await env.service.run(env.note);
		expect(result.uploadedCount).toBe(1); expect(editor.transaction).toHaveBeenCalledTimes(1); expect(view.save).toHaveBeenCalledTimes(1);
		expect(env.contents.get(env.note)).toBe(editor.getValue()); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
	it('多个内容不同的打开视图拒绝，零网络', async () => {
		const env = syncEnv(); const first = editableView(env, env.note, '![[assets/pic.png]]');
		const second = editableView(env, env.note, 'other'); env.app.workspace.getLeavesOfType.mockReturnValue([{ view: first.view }, { view: second.view }]);
		await expect(env.service.run(env.note)).rejects.toThrow('不同内容'); expect(env.uploader.uploadFile).not.toHaveBeenCalled();
	});
	it('保存失败保留源文件；编辑器变化不使用旧文覆盖', async () => {
		const env = syncEnv({ deleteLocalAfterUpload: true }); const { editor, view } = editableView(env, env.note, '![[assets/pic.png]]');
		view.save.mockRejectedValueOnce(new Error('save failed'));
		await expect(env.service.run(env.note)).rejects.toThrow('save failed');
		expect(env.contents.get(env.note)).toBe('![[assets/pic.png]]'); expect(editor.getValue()).not.toBe(env.contents.get(env.note)); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('没有成功项不提交', async () => {
		const env = syncEnv(); env.uploader.uploadFile.mockRejectedValue(new Error('offline'));
		const result = await env.service.run(env.note); expect(result.failedCount).toBe(1); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
	it('同篇锁串行、不同篇不阻塞，异常会释放锁', async () => {
		const env = syncEnv(), entered = deferred(), release = deferred(); const order: string[] = [];
		const first = env.transaction.withLock(env.note, async () => { order.push('a'); entered.resolve(); await release.promise; throw new Error('fail'); });
		const caught = first.catch(() => undefined); await entered.promise;
		const second = env.transaction.withLock(env.note, async () => { order.push('b'); });
		await env.transaction.withLock(makeFile('other.md'), async () => { order.push('other'); });
		expect(order).toEqual(['a', 'other']); release.resolve(); await caught; await second; expect(order).toEqual(['a', 'other', 'b']);
	});
});

describe('view/file identity during transfer', () => {
	it('切换到同文不同文件也拒绝提交；重命名后保留远端结果供重跑', async () => {
		for (const mode of ['switch', 'rename']) {
			const env = syncEnv(); const { editor, view } = editableView(env, env.note, '![[assets/pic.png]]');
			const original = env.uploader.uploadFile.getMockImplementation()!;
			env.uploader.uploadFile.mockImplementationOnce(async (...args) => {
				if (mode === 'switch') view.file = makeFile('other.md');
				else env.note.path = 'moved.md';
				return original(...args);
			});
			await expect(env.service.run(env.note)).rejects.toThrow('冲突'); expect(editor.transaction).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		}
	});
});
