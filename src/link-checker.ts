import type { App, TFile } from 'obsidian';
import { scanAttachmentReferences } from './attachment-links';
import { parseConfiguredCosUrl, defaultObjectOrigin, validateCustomDomain } from './domain-policy';
import { parseObjectsPage, requestAdapter, type ObjectResponse, type ListedObject, type RequestAdapter } from './cos-client';
import { sanitizeObjectPath } from './naming';
import { CancelToken, Semaphore, batchConcurrency } from './operation-control';
import { redactReport } from './note-sync-service';
import { NoteTransaction } from './note-transaction';
import type { TencentCosSettings } from './types';

export interface LinkReference { notePath: string; line: number }
export interface CheckedLink {
	url: string; key: string; references: LinkReference[];
	status?: number; error?: string;
}
export interface LinkCheckReport {
	noteCount: number; scannedNotes: number; referenceCount: number; objectCount: number;
	links: CheckedLink[]; scanComplete: boolean; checksComplete: boolean; cancelled: boolean;
	warnings: string[];
	orphans: { state: 'not-requested' | 'complete' | 'incomplete' | 'denied'; objects: ListedObject[]; totalBytes: number; message?: string };
}
export interface LinkCheckProgress { phase: 'scan' | 'check' | 'orphans'; completed: number; total: number }
export interface ObjectLister { listObjectsPage(prefix: string, marker?: string, maxKeys?: number): Promise<ObjectResponse> }

/** 原 URL 检查不签名、不解锁；此服务没有写笔记或写云对象的接口。 */
export class LinkChecker {
	readonly token = new CancelToken();
	private readonly snapshots = new Map<TFile, string>();
	private scanRevision = 0;
	private lastProgress = 0;
	private readonly transaction: NoteTransaction;
	constructor(private readonly app: App, private readonly settings: TencentCosSettings,
		private readonly readNote: (note: TFile) => Promise<string> = note => app.vault.read(note),
		private readonly revision: () => number = () => 0, private readonly request: RequestAdapter = requestAdapter) { this.transaction = new NoteTransaction(app); }
	private viewsMatchSnapshots(): boolean {
		return [...this.snapshots].every(([note, text]) => this.transaction.views(note).every(view => view.file?.path === note.path && view.editor.getValue() === text));
	}
	cancel(): void { this.token.cancel(); }
	private progress(callback: ((state: LinkCheckProgress) => void) | undefined, state: LinkCheckProgress, force = false): void {
		if (force || Date.now() - this.lastProgress >= 150) { this.lastProgress = Date.now(); callback?.(state); }
	}
	private suspectedConfiguredUrl(value: string): boolean {
		try {
			const url = new URL(value), bucket = new URL(defaultObjectOrigin(this.settings));
			const custom = validateCustomDomain(this.settings.customDomain, this.settings);
			return url.hostname === bucket.hostname || (custom.valid && !!custom.origin && url.origin === custom.origin);
		} catch { return false; }
	}
	async scan(onProgress?: (state: LinkCheckProgress) => void): Promise<LinkCheckReport> {
		this.snapshots.clear(); this.scanRevision = this.revision();
		const notes = this.app.vault.getMarkdownFiles();
		const report: LinkCheckReport = { noteCount: notes.length, scannedNotes: 0, referenceCount: 0, objectCount: 0, links: [],
			scanComplete: true, checksComplete: false, cancelled: false, warnings: [], orphans: { state: 'not-requested', objects: [], totalBytes: 0 } };
		const urls = new Map<string, CheckedLink>(), keys = new Set<string>();
		for (const note of notes) {
			if (this.token.cancelled) break;
			try {
				const text = await this.readNote(note); this.snapshots.set(note, text);
				const scan = scanAttachmentReferences(text);
				if (!scan.complete) { report.scanComplete = false; report.warnings.push(`${note.path}：引用语法无法完整解析，不能确定孤儿对象`); }
				for (const link of scan.links) {
					if (!link.isExternal) continue;
					const object = parseConfiguredCosUrl(link.path, this.settings);
					if (!object) {
						if (this.suspectedConfiguredUrl(link.path)) { report.scanComplete = false; report.warnings.push(`${note.path}:${link.line} 配置域名链接无法安全解析：${link.path.split('?')[0]}`); }
						continue;
					}
					let item = urls.get(link.path);
					if (!item) { item = { url: link.path, key: object.key, references: [] }; urls.set(link.path, item); }
					item.references.push({ notePath: note.path, line: link.line }); keys.add(object.key); report.referenceCount++;
				}
			} catch { report.scanComplete = false; report.warnings.push(`${note.path}：Markdown 读取失败`); }
			report.scannedNotes++;
			this.progress(onProgress, { phase: 'scan', completed: report.scannedNotes, total: notes.length });
			if (report.scannedNotes % 50 === 0) await new Promise(resolve => window.setTimeout(resolve, 0));
		}
		report.links = [...urls.values()]; report.objectCount = keys.size;
		report.cancelled = this.token.cancelled;
		report.scanComplete &&= !report.cancelled && this.scanRevision === this.revision();
		if (!this.viewsMatchSnapshots()) { report.scanComplete = false; report.warnings.push('编辑视图与引用快照不同，无法完整判断孤儿对象'); }
		this.progress(onProgress, { phase: 'scan', completed: report.scannedNotes, total: notes.length }, true);
		return report;
	}
	async check(report: LinkCheckReport, onProgress?: (state: LinkCheckProgress) => void): Promise<void> {
		const limiter = new Semaphore(batchConcurrency(this.settings.batchConcurrency));
		let next = 0, completed = 0;
		const worker = async (): Promise<void> => {
			while (!this.token.cancelled && next < report.links.length) {
				const item = report.links[next++];
				let response: ObjectResponse | undefined;
				try { response = await limiter.run(() => this.request({ url: item.url, method: 'HEAD', throw: false })); } catch { /* GET 可恢复不支持 HEAD 的服务。 */ }
				if (response?.status !== 200 && !this.token.cancelled) {
					try { response = await limiter.run(() => this.request({ url: item.url, method: 'GET', headers: { Range: 'bytes=0-0' }, throw: false })); }
					catch { response = undefined; item.error = '网络请求异常'; }
				}
				if (response) { item.status = response.status; if (response.status !== 200 && response.status !== 206) item.error = `HTTP ${response.status}`; }
				completed++;
				this.progress(onProgress, { phase: 'check', completed, total: report.links.length });
			}
		};
		await Promise.all(Array.from({ length: batchConcurrency(this.settings.batchConcurrency) }, worker));
		report.cancelled = this.token.cancelled; report.checksComplete = !report.cancelled && completed === report.links.length;
		this.progress(onProgress, { phase: 'check', completed, total: report.links.length }, true);
	}
	/** 完整列举和引用快照复查均成功，才发布确定的孤儿清单。 */
	async findOrphans(report: LinkCheckReport, client: ObjectLister, onProgress?: (state: LinkCheckProgress) => void): Promise<void> {
		report.orphans = { state: 'incomplete', objects: [], totalBytes: 0, message: '扫描不完整，无法完整判断孤儿对象' };
		if (!report.scanComplete || this.token.cancelled) { report.cancelled = this.token.cancelled; return; }
		const normalized = sanitizeObjectPath(this.settings.prefix), prefix = normalized ? `${normalized}/` : '';
		const objects = new Map<string, ListedObject>(), markers = new Set<string>();
		let marker = '', pages = 0;
		try {
			while (!this.token.cancelled) {
				const response = await client.listObjectsPage(prefix, marker, 500);
				if (response.status === 403) {
					report.orphans.state = 'denied'; report.orphans.message = '缺少 ListBucket/ListObjects 权限，链接检查已完成，无法完整判断孤儿对象'; return;
				}
				if (response.status !== 200) throw new Error(`ListObjects HTTP ${response.status}`);
				const page = parseObjectsPage(response.bytes);
				for (const item of page.objects) if (!item.key.endsWith('/') && item.key.startsWith(prefix)) objects.set(item.key, item);
				this.progress(onProgress, { phase: 'orphans', completed: ++pages, total: 0 }, true);
				if (!page.truncated) break;
				const following = page.nextMarker ?? page.objects[page.objects.length - 1]?.key;
				if (!following || following === marker || markers.has(following)) throw new Error('ListObjects 分页 marker 无效或重复');
				markers.add(following); marker = following;
				await new Promise(resolve => window.setTimeout(resolve, 0));
			}
			if (this.token.cancelled) { report.cancelled = true; return; }
			const notes = this.app.vault.getMarkdownFiles();
			if (notes.length !== this.snapshots.size || this.scanRevision !== this.revision()) throw new Error('引用扫描后笔记发生变化');
			for (const note of notes) {
				if (this.token.cancelled) { report.cancelled = true; return; }
				if (await this.readNote(note) !== this.snapshots.get(note)) throw new Error('引用扫描后笔记发生变化');
			}
			if (this.token.cancelled) { report.cancelled = true; return; }
			if (this.scanRevision !== this.revision()) throw new Error('引用扫描后笔记发生变化');
			if (!this.viewsMatchSnapshots()) throw new Error('引用扫描后编辑视图发生变化');
			const referenced = new Set(report.links.map(item => item.key));
			const orphans = [...objects.values()].filter(item => !referenced.has(item.key));
			report.orphans = { state: 'complete', objects: orphans, totalBytes: orphans.reduce((sum, item) => sum + item.size, 0) };
		} catch (error) {
			report.orphans.message = `孤儿检测不完整：${redactReport(error instanceof Error ? error.message : '列举或读取失败')}`;
		}
	}
}

export function formatLinkCheckReport(report: LinkCheckReport): string {
	const healthy = report.links.filter(item => item.status === 200).length;
	const ranged = report.links.filter(item => item.status === 206).length;
	const failed = report.links.filter(item => item.error);
	const pending = report.links.filter(item => item.status === undefined && !item.error).length;
	const lines = ['COS 链接体检（只读）', `笔记 ${report.scannedNotes}/${report.noteCount}；总引用 ${report.referenceCount}；唯一 URL ${report.links.length}；唯一对象 ${report.objectCount}`,
		`HTTP 200：${healthy}；范围可达 HTTP 206：${ranged}；失败 URL：${failed.length}；未完成：${pending}`,
		`引用扫描：${report.scanComplete ? '完整' : '不完整'}；链接检查：${report.checksComplete ? '完整' : '不完整'}${report.cancelled ? '（已取消）' : ''}`];
	for (const item of [...failed, ...report.links.filter(item => item.status === 206)]) {
		for (const ref of item.references) lines.push(`${ref.notePath}:${ref.line} | ${item.url.split('?')[0]} | ${item.error ?? '范围可达 HTTP 206'}`);
	}
	lines.push(...report.warnings);
	if (report.orphans.state === 'complete') {
		lines.push(`孤儿对象：${report.orphans.objects.length}；总字节：${report.orphans.totalBytes}`);
		lines.push(...report.orphans.objects.map(item => `${item.key} | ${item.size} 字节`));
	} else lines.push(report.orphans.message ?? '未请求孤儿检测');
	return redactReport(lines.join('\n'));
}
