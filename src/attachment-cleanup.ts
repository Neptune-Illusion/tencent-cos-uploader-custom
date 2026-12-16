import { TFile, type App } from 'obsidian';
import { scanAttachmentReferences } from './attachment-links';
import { localAttachmentPath, resolveLocalAttachment } from './attachment-resolver';
import { md5ArrayBuffer } from './hash';
import type { NoteTransaction } from './note-transaction';
import type { TencentCosSettings, TransferFailure, UploadResult } from './types';

export interface CleanupCandidate { file: TFile; sourceMd5: string; result?: UploadResult }
/** 只能收集已经落盘的引用；批量在所有 worker 收尾后 flush。 */
export class AttachmentCleanup {
	private readonly candidates = new Map<string, CleanupCandidate>();
	constructor(private readonly app: App, private readonly transaction: NoteTransaction,
		private readonly revision: () => number, private readonly active: () => void) { }
	collect(candidate: CleanupCandidate): void { if (candidate.file.extension.toLowerCase() !== 'md') this.candidates.set(candidate.file.path, candidate); }
	private viewGuard(): () => void {
		const snapshots = this.app.vault.getMarkdownFiles().map(note => ({ note, path: note.path,
			views: this.transaction.views(note).map(view => ({ editor: view.editor, text: view.editor.getValue() })) }));
		return () => {
			if (snapshots.map(x => x.path).join('\n') !== this.app.vault.getMarkdownFiles().map(x => x.path).join('\n')) throw new Error('删除前笔记集合发生变化，保留附件');
			for (const snapshot of snapshots) {
				const current = this.transaction.views(snapshot.note);
				if (current.length !== snapshot.views.length || snapshot.views.some(prior => !current.some(view => view.editor === prior.editor && view.file?.path === snapshot.path && view.editor.getValue() === prior.text))) throw new Error('删除前编辑视图发生变化，保留附件');
			}
		};
	}
	async hasReferences(file: TFile, strictIncomplete = false): Promise<boolean> {
		const before = this.revision();
		const notes = this.app.vault.getMarkdownFiles();
		for (const note of notes) {
			if (this.app.metadataCache.resolvedLinks?.[note.path]?.[file.path]) return true;
			const disk = await this.app.vault.read(note);
			const texts = [disk, ...this.transaction.views(note).map(x => x.editor.getValue())];
			for (const text of texts) {
				const scan = scanAttachmentReferences(text);
				if (!scan.complete) {
					// 无法完整解析的语法（如笔记内的 HTML 标签）只有在该笔记文本确实包含目标文件名/主干名时
					// 才可能引用当前附件；完全不含目标名时不应阻断全库其它附件的安全清理。
					const lower = text.toLowerCase();
					const variants = [file.name, file.basename].flatMap(name => [name, encodeURIComponent(name)]).map(name => name.toLowerCase());
					if (strictIncomplete || variants.some(name => name && lower.includes(name))) throw new Error('引用语法无法完整解析，保留附件');
					continue;
				}
				for (const link of scan.links) {
					if (link.isExternal) continue;
					const resolved = resolveLocalAttachment(this.app, link.path, note, link.syntax);
					if (resolved?.path === file.path) return true;
					// 未解析/歧义的同名引用无法证明安全，保守保留。
					if (!resolved) {
						const path = localAttachmentPath(link.path, link.syntax);
						if (path === null) throw new Error('本地引用路径无法安全解析，保留附件');
						if (path.split('/').pop()?.toLowerCase() === file.name.toLowerCase()) return true;
					}
				}
			}
		}
		if (before !== this.revision() || notes.map(x => x.path).join('\n') !== this.app.vault.getMarkdownFiles().map(x => x.path).join('\n')) throw new Error('引用扫描期间库发生变化，保留附件');
		return false;
	}
	async flush(settings: TencentCosSettings, cancelled = () => false, permanentConfirmed = false): Promise<TransferFailure[]> {
		const failures: TransferFailure[] = [];
		if (!settings.deleteLocalAfterUpload) return failures;
		for (const { file, sourceMd5, result } of this.candidates.values()) {
			if (cancelled()) break;
			try {
				this.active();
				if (file.extension.toLowerCase() === 'md' || !sourceMd5) continue;
				if (result && result.verification !== 'verified') throw new Error('对象未完成校验，保留附件');
				if (settings.deleteMode === 'permanent' && !permanentConfirmed) throw new Error('永久删除尚未确认，保留附件');
				const current = this.app.vault.getAbstractFileByPath(file.path);
				if (!(current instanceof TFile)) continue;
				const version = this.revision();
				const guardViews = this.viewGuard();
				if (await this.hasReferences(current)) throw new Error('仍有本地引用，未删除');
				if (await md5ArrayBuffer(await this.app.vault.readBinary(current)) !== sourceMd5) throw new Error('源文件内容已变化，保留附件');
				this.active();
				if (cancelled()) break;
				if (version !== this.revision()) throw new Error('删除前库发生变化，保留附件');
				guardViews();
				if (settings.deleteMode === 'permanent') await this.app.vault.delete(current, true);
				else await this.app.fileManager.trashFile(current);
			} catch (error) {
				failures.push({ stage: 'delete', target: 'primary', code: 'CLEANUP_RETAINED', raw: file.path, reason: error instanceof Error ? error.message : '附件清理失败' });
			}
		}
		this.candidates.clear(); return failures;
	}
	/** 下载暂存失败时只回收本操作创建且字节未变、没有引用的文件。 */
	async rollback(files: Array<{ file: TFile; md5: string }>): Promise<TransferFailure[]> {
		const failures: TransferFailure[] = [];
		for (const { file, md5 } of files) {
			try {
				if (file.extension.toLowerCase() === 'md') throw new Error('Markdown 永不删除，暂存文件已保留');
				this.active(); const version = this.revision();
				const guardViews = this.viewGuard();
				if (await this.hasReferences(file, true) || await md5ArrayBuffer(await this.app.vault.readBinary(file)) !== md5 || version !== this.revision()) throw new Error('暂存附件无法安全回滚，已保留');
				this.active(); guardViews(); await this.app.fileManager.trashFile(file);
			} catch { failures.push({ stage: 'delete', target: 'primary', code: 'STAGED_RETAINED', raw: file.path, reason: '暂存附件未被引用但无法证明安全回滚，已保留' }); }
		}
		return failures;
	}
}
