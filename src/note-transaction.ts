import { MarkdownView, type App, type Editor, type TFile } from 'obsidian';
import { applyReplacements, type Replacement } from './attachment-links';

export interface EditorBinding { editor: Editor; file: TFile | null; save?: () => Promise<void> }
export interface NoteSnapshot { note: TFile; path: string; text: string; diskText: string; views: EditorBinding[] }
/** 所有入口共享此实例；锁覆盖快照、传输和提交，释放失败也不会阻塞后续重跑。 */
export class NoteTransaction {
	private readonly locks = new Map<string, Promise<void>>();
	constructor(private readonly app: App) { }
	async withLock<T>(note: TFile, action: () => Promise<T>): Promise<T> {
		const path = note.path;
		const previous = this.locks.get(path) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>(resolve => { release = resolve; });
		this.locks.set(path, current);
		await previous;
		try { return await action(); }
		finally { release(); if (this.locks.get(path) === current) this.locks.delete(path); }
	}
	views(note: TFile): EditorBinding[] {
		return (this.app.workspace.getLeavesOfType('markdown') ?? []).flatMap(leaf => {
			const view = leaf.view;
			return view instanceof MarkdownView && view.file?.path === note.path ? [{ editor: view.editor, get file() { return view.file; }, save: () => view.save() }] : [];
		});
	}
	async snapshot(note: TFile, binding?: EditorBinding): Promise<NoteSnapshot> {
		const views = this.views(note);
		if (binding && !views.some(x => x.editor === binding.editor)) views.push(binding);
		const diskText = await this.app.vault.read(note);
		const text = views.length ? views[0].editor.getValue() : diskText;
		if (views.some(x => x.file?.path !== note.path || x.editor.getValue() !== text)) throw new Error('笔记存在不同内容的编辑视图，提交冲突');
		return { note, path: note.path, text, diskText, views };
	}
	async commit(snapshot: NoteSnapshot, replacements: Replacement[], active: () => void, guard: () => void = () => undefined): Promise<boolean> {
		if (!replacements.length) return false;
		const next = applyReplacements(snapshot.text, replacements);
		if (next === snapshot.text) return false;
		active(); guard();
		if (snapshot.note.path !== snapshot.path) throw new Error('笔记已移动，提交冲突');
		const views = this.views(snapshot.note);
		for (const prior of snapshot.views) if (!views.some(x => x.editor === prior.editor)) views.push(prior);
		if (views.length) {
			if (await this.app.vault.read(snapshot.note) !== snapshot.diskText) throw new Error('笔记磁盘内容已变化，提交冲突');
			active(); guard();
			if (views.some(x => x.file?.path !== snapshot.note.path || x.editor.getValue() !== snapshot.text)) throw new Error('笔记内容已变化，提交冲突');
			// 一次 transaction；其它视图由 Obsidian 的文档同步更新。
			const editor = views[0].editor;
			editor.transaction({ changes: replacements.map(x => ({ from: editor.offsetToPos(x.start), to: editor.offsetToPos(x.end), text: x.text })) });
			if (!views[0].save) throw new Error('编辑器待保存，保留本地附件');
			await views[0].save();
		} else {
			await this.app.vault.process(snapshot.note, current => {
				active(); guard();
				if (current !== snapshot.text) throw new Error('笔记内容已变化，提交冲突');
				return next;
			});
		}
		if (await this.app.vault.read(snapshot.note) !== next || views.some(x => x.editor.getValue() !== next)) throw new Error('笔记未确认落盘，保留本地附件');
		return true;
	}
}
