import { requestUrl, type App, type TFile } from 'obsidian';
import { extractAttachmentLinks, assertLocalAttachmentPath, buildLocalAttachmentLink, buildRemoteAttachmentLink, type PositionedAttachmentLink, type Replacement } from './attachment-links';
import { classifyAttachment, isUploadableAttachment, resolveLocalAttachment } from './attachment-resolver';
import { AttachmentCleanup, type CleanupCandidate } from './attachment-cleanup';
import { shouldExcludeNote } from './exclusion-rules';
import { md5ArrayBuffer } from './hash';
import { NoteTransaction, type EditorBinding } from './note-transaction';
import type { CancelToken, RequestLimiter } from './operation-control';
import { TransferStatistics } from './transfer-statistics';
import type { NoteContext, TencentCosSettings, TransferFailure, UploadResult } from './types';
import type { TencentCosUploader } from './uploader';
import { extensionForMimeType, filenameFromUrl, getErrorMessage, getMimeType, hasFileExtension, isImageExtension, sanitizeFileName } from './utils';

export type Direction = 'upload' | 'download';
export interface NoteRunOptions {
	direction?: Direction; includeExternalImages?: boolean; mode?: 'all' | 'images-only';
	binding?: EditorBinding; range?: { start: number; end: number; text: string; guard: () => void };
	sourcePath?: string; token?: CancelToken; limiter?: RequestLimiter; cleanup?: AttachmentCleanup;
	statistics?: TransferStatistics; permanentConfirmed?: boolean; onProgress?: () => void;
}
export interface NoteResult {
	uploadedCount: number; downloadedCount: number; failedCount: number; cancelledCount: number;
	referenceCount: number; skippedCount: number; excluded: boolean; failures: TransferFailure[]; uncommittedCount: number;
	uploadedObjectCount: number; backupUploadedObjectCount: number; dedupedCount: number;
	dedupedReferenceCount: number; backupWarningCount: number;
}
export function failureFor(error: unknown, note: TFile, link?: PositionedAttachmentLink, stage: TransferFailure['stage'] = 'upload'): TransferFailure {
	const detail = error as { failure?: TransferFailure; httpStatus?: number; stage?: string };
	const message = getErrorMessage(error);
	const httpStatus = detail?.failure?.httpStatus ?? detail?.httpStatus ?? (/HTTP (\d{3})/.exec(message)?.[1] ? Number(/HTTP (\d{3})/.exec(message)![1]) : undefined);
	if (/完整性校验|COS 校验/.test(message)) stage = 'verify';
	return { stage, target: 'primary', code: 'TRANSFER_FAILED', reason: redactReport(getErrorMessage(error)),
		...detail?.failure, notePath: note.path, line: link?.line, raw: link ? redactReport(link.raw) : undefined, httpStatus };
}
/** 报告不泄露私有 URL 签名；错误中的任意 URL 同样去 query。 */
export function redactReport(text: string): string {
	return text.replace(/https?:\/\/[^\s<>"\])]+/g, value => value.split('?')[0]).replace(/(Authorization|SecretKey|q-signature)\s*[:=]\s*[^\s,]+/gi, '$1[已隐藏]');
}
export class NoteSyncService {
	constructor(private readonly app: App, readonly transaction: NoteTransaction, private readonly uploader: TencentCosUploader,
		readonly settings: TencentCosSettings, private readonly active: () => void, private readonly revision: () => number,
		private readonly markDownload: (path: string) => void) { }
	newCleanup(): AttachmentCleanup { return new AttachmentCleanup(this.app, this.transaction, this.revision, this.active); }
	context(note: TFile): NoteContext {
		return { noteName: note.basename || '未命名', notePath: note.path, folderPath: note.parent?.path === '/' ? '' : note.parent?.path ?? '', vaultName: this.app.vault.getName() };
	}
	eligible(note: TFile, text: string, options: NoteRunOptions): PositionedAttachmentLink[] {
		return extractAttachmentLinks(text).filter(link => {
			if (link.destinationComplete === false) return false;
			if (options.range && (link.start < options.range.start || link.end > options.range.end)) return false;
			if (options.direction === 'download') return link.isExternal && this.uploader.isCosUrl(link.path);
			if (link.isExternal) return !!options.includeExternalImages && link.isImage && !this.uploader.isCosUrl(link.path);
			const file = resolveLocalAttachment(this.app, link.path, note, link.syntax);
			if (file) return isUploadableAttachment(file, this.settings) && (!options.sourcePath || file.path === options.sourcePath) && (options.mode !== 'images-only' || classifyAttachment(file) === 'image');
			// Missing attachment paths are reported, rather than silently declaring a clean run.
			const extension = link.path.split('#')[0].split('.').pop() ?? '';
			return !options.sourcePath && isUploadableAttachment({ extension }, this.settings) && (options.mode !== 'images-only' || classifyAttachment({ extension }) === 'image');
		});
	}
	async uploadAsset(file: File, note: TFile, statistics: TransferStatistics, options: NoteRunOptions = {}): Promise<UploadResult> {
		this.active();
		return this.uploader.uploadFile(file, this.context(note), { signal: options.token?.signal, requestLimiter: options.limiter, onPut: statistics.recordPut });
	}
	async run(note: TFile, options: NoteRunOptions = {}): Promise<NoteResult> {
		return this.transaction.withLock(note, async () => {
			this.active();
			const statistics = new TransferStatistics(options.statistics);
			const result: NoteResult = { ...statistics.snapshot(), downloadedCount: 0, failedCount: 0, cancelledCount: 0, referenceCount: 0, skippedCount: 0, excluded: false, failures: [], uncommittedCount: 0 };
			const snapshot = await this.transaction.snapshot(note, options.binding);
			if (options.direction !== 'download' && shouldExcludeNote(this.app, note, this.settings, snapshot.text).excluded) { result.excluded = true; return result; }
			if (options.range && snapshot.text.slice(options.range.start, options.range.end) !== options.range.text) throw new Error('选区内容已变化，提交冲突');
			const links = this.eligible(note, snapshot.text, options); result.referenceCount = links.length;
			const replacements: Replacement[] = [];
			const transfers: UploadResult[] = [];
			const cleanup = options.cleanup ?? this.newCleanup();
			const candidates: CleanupCandidate[] = [];
			const staged: Array<{ file: TFile; md5: string }> = [];
			const uploaded = new Map<string, { result: UploadResult; file: { name: string; extension: string } }>();
			const downloaded = new Map<string, TFile>();
			const resourceFailures = new Map<string, { error: unknown; stage: TransferFailure['stage'] }>();
			const committedObjects = new Set<string>();
			for (let index = 0; index < links.length; index++) {
				if (options.token?.cancelled) { result.cancelledCount += links.length - index; break; }
				this.active();
				const link = links[index];
				let resource = link.path;
				let stage: TransferFailure['stage'] = options.direction === 'download' ? 'download' : 'resolve';
				try {
					let replacement: string;
					if (options.direction === 'download') {
						const key = this.uploader.getObjectKeyFromUrl(link.path);
						if (!key) throw new Error('无法解析 COS 对象路径');
						resource = key;
						const failed = resourceFailures.get(resource); if (failed) { stage = failed.stage; throw failed.error; }
						let saved = downloaded.get(key);
						if (!saved) {
							const data = await this.uploader.downloadObject(key, { requestLimiter: options.limiter });
							// 对 wiki 分隔符先净化文件名；附件目录若仍无法表达，在创建前拒绝。
							const original = sanitizeFileName(filenameFromUrl(link.path)).replace(/#/g, '-');
							const filename = isImageExtension(original.split('.').pop() ?? '') ? original.replace(/[[\]^]/g, '-') : original;
							const path = await this.app.fileManager.getAvailablePathForAttachment(filename, note.path);
							assertLocalAttachmentPath({ extension: path.split('.').pop() ?? '' }, path);
							if (this.app.vault.getAbstractFileByPath(path)) throw new Error('附件路径已存在，拒绝覆盖');
							this.active(); this.markDownload(path);
							saved = await this.app.vault.createBinary(path, data.bytes);
							staged.push({ file: saved, md5: await md5ArrayBuffer(data.bytes) }); downloaded.set(key, saved);
						}
						// 使用完整库内路径，避免同名文件及 fileToLinktext 缩短路径后的歧义。
						replacement = buildLocalAttachmentLink(link, saved, saved.path);
					} else {
						const file = link.isExternal ? null : resolveLocalAttachment(this.app, link.path, note, link.syntax);
						if (!link.isExternal && !file) throw new Error('无法唯一解析本地附件');
						const identity = file?.path ?? link.path; resource = identity;
						const failed = resourceFailures.get(resource); if (failed) { stage = failed.stage; throw failed.error; }
						let asset = uploaded.get(identity);
						if (!asset) {
							stage = 'prepare';
							let data: ArrayBuffer, filename: string, mime: string;
							if (file) { data = await this.app.vault.readBinary(file); filename = file.name.replace(/\s/g, ''); mime = getMimeType(file.extension); }
							else {
								const fetch = () => requestUrl({ url: link.path, method: 'GET' });
								const response = await (options.limiter ? options.limiter.run(fetch) : fetch());
								if (response.status !== 200) throw new Error(`外链下载失败 [HTTP ${response.status}]`);
								data = response.arrayBuffer;
								mime = (response.headers['content-type'] || 'image/png').split(';')[0].trim();
								filename = filenameFromUrl(link.path); if (!hasFileExtension(filename)) filename += extensionForMimeType(mime);
							}
							const sourceMd5 = await md5ArrayBuffer(data);
							stage = 'upload';
							const upload = await this.uploadAsset(new File([data], filename, { type: mime }), note, statistics, options);
							asset = { result: upload, file: file ?? { name: filename, extension: filename.split('.').pop() ?? '' } };
							uploaded.set(identity, asset);
							if (file) candidates.push({ file, sourceMd5: upload.sourceMd5 ?? sourceMd5, result: upload });
						}
						replacement = buildRemoteAttachmentLink(link, asset.file, asset.result); transfers.push(asset.result);
						if (asset.result.backup.error) result.failures.push({ ...asset.result.backup.error, notePath: note.path, line: link.line, raw: redactReport(link.raw) });
					}
					if (replacement !== link.raw) replacements.push({ start: link.start, end: link.end, expectedRaw: link.raw, text: replacement });
				} catch (error) {
					if (options.token?.cancelled && error instanceof Error && (error.name === 'AbortError' || /^(?:去重索引)?操作已取消$/.test(error.message))) result.cancelledCount++;
					else { resourceFailures.set(resource, { error, stage }); result.failedCount++; result.failures.push(failureFor(error, note, link, stage)); }
				}
				options.onProgress?.();
			}
			try {
				if (await this.transaction.commit(snapshot, replacements, this.active, options.range?.guard)) {
					if (options.direction === 'download') result.downloadedCount = replacements.length;
					else {
						for (const transfer of transfers) { statistics.recordCommitted(transfer); if (transfer.source === 'uploaded') committedObjects.add(JSON.stringify(transfer.object)); }
						for (const candidate of candidates) cleanup.collect(candidate);
					}
				}
			} catch (error) {
				result.failedCount += replacements.length; result.uncommittedCount = statistics.snapshot().uploadedObjectCount;
				result.failures.push(failureFor(error, note, undefined, 'commit'));
				result.failures.push(...await cleanup.rollback(staged));
				Object.assign(result, statistics.snapshot());
				throw new NoteCommitError(getErrorMessage(error), result);
			}
			if (!options.cleanup) result.failures.push(...await cleanup.flush(this.settings, () => !!options.token?.cancelled, options.permanentConfirmed));
			result.uncommittedCount = Math.max(0, statistics.snapshot().uploadedObjectCount - committedObjects.size);
			Object.assign(result, statistics.snapshot());
			return result;
		});
	}
}
export class NoteCommitError extends Error { constructor(message: string, readonly result: NoteResult) { super(message); } }
