import type { App, TFile } from 'obsidian';
import { shouldExcludeNote } from './exclusion-rules';
import { resolveLocalAttachment } from './attachment-resolver';
import { batchConcurrency, CancelToken, Semaphore } from './operation-control';
import { NoteCommitError, failureFor, redactReport, type Direction, type NoteResult, type NoteSyncService } from './note-sync-service';
import { TransferStatistics } from './transfer-statistics';
import type { TransferFailure, TencentCosSettings } from './types';

export interface PlannedNote { note: TFile; references: number }
export interface BatchPlan {
	direction: Direction; notes: PlannedNote[]; totalNotes: number; localReferences: number; cosReferences: number;
	externalReferences: number; uniqueResources: number; knownBytes: number; unknownSizes: number;
	excludedNotes: number; backupNotes: number; predictableHits: number | null; failures: TransferFailure[]; policy: string;
}
export interface BatchProgress { totalNotes: number; processedNotes: number; totalReferences: number; success: number; failed: number; cancelled: number; deduped: number; cancelling: boolean; processedReferences: number }
export interface BatchReport extends BatchProgress {
	failures: TransferFailure[]; failedNotes: number; uncommittedCount: number; uploadedObjectCount: number; backupUploadedObjectCount: number; backupWarningCount: number; skipped: number;
}
export function describePolicy(settings: TencentCosSettings, direction: Direction = 'upload'): string {
	if (direction === 'download') return `下载${settings.verifyAfterUpload ? '校验通过' : '返回 200 并检查长度（未启用完整性校验）'}后保存并一次改链；不会删除 COS 文件。`;
	const verification = settings.verifyAfterUpload ? '上传并校验成功' : '上传返回 200 后改链；未启用完整性校验，未校验源文件保留';
	const deletion = !settings.deleteLocalAfterUpload ? '不删除本地附件' : settings.deleteMode === 'permanent' ? '已校验成功、链接落盘且没有剩余本地引用的源文件将永久删除，不可恢复' : '已校验成功、链接落盘且没有剩余本地引用的源文件将移入回收站';
	const backup = settings.enableBackupBucket ? `备份已开启，失败策略 ${settings.backupFailurePolicy === 'warn' ? '警告并继续' : '中止该资源'}` : '备份关闭';
	return `${verification}，每篇一次改链；${deletion}；Markdown 永不删除；${backup}。`;
}
export class BatchRunner {
	readonly token = new CancelToken();
	constructor(private readonly app: App, private readonly service: NoteSyncService) { }
	cancel(): void { this.token.cancel(); }
	async plan(direction: Direction, onScan?: (count: number) => void): Promise<BatchPlan> {
		const plan: BatchPlan = { direction, notes: [], totalNotes: 0, localReferences: 0, cosReferences: 0, externalReferences: 0, uniqueResources: 0, knownBytes: 0, unknownSizes: 0, excludedNotes: 0, backupNotes: 0, predictableHits: null, failures: [], policy: describePolicy(this.service.settings, direction) };
		const unique = new Set<string>();
		for (const note of this.app.vault.getMarkdownFiles()) {
			if (this.token.cancelled) break;
			plan.totalNotes++;
			if (direction === 'upload' && note.name.endsWith('-backup.md')) { plan.backupNotes++; continue; }
			try {
				const { text } = await this.service.transaction.snapshot(note);
				if (direction === 'upload' && shouldExcludeNote(this.app, note, this.service.settings, text).excluded) { plan.excludedNotes++; continue; }
				const links = this.service.eligible(note, text, { direction, includeExternalImages: true });
				plan.notes.push({ note, references: links.length });
				for (const link of links) {
					if (direction === 'download') plan.cosReferences++;
					else if (link.isExternal) plan.externalReferences++;
					else plan.localReferences++;
					const file = link.isExternal ? null : resolveLocalAttachment(this.app, link.path, note, link.syntax);
					const id = file?.path ?? (link.isExternal ? link.path.split('?')[0] : `${note.path}:${link.path}`);
					if (unique.has(id)) continue;
					unique.add(id);
					if (file?.stat && Number.isFinite(file.stat.size)) plan.knownBytes += file.stat.size;
					else plan.unknownSizes++;
				}
			} catch (error) { plan.failures.push(failureFor(error, note, undefined, 'resolve')); }
			onScan?.(plan.totalNotes);
			if (plan.totalNotes % 50 === 0) await new Promise<void>(resolve => window.setTimeout(resolve, 0));
		}
		plan.uniqueResources = unique.size; return plan;
	}
	async run(plan: BatchPlan, onProgress: (progress: BatchProgress) => void = () => undefined, permanentConfirmed = false): Promise<BatchReport> {
		const count = batchConcurrency(this.service.settings.batchConcurrency);
		const limiter = new Semaphore(count), statistics = new TransferStatistics(), cleanup = this.service.newCleanup();
		const report: BatchReport = { totalNotes: plan.notes.length, processedNotes: 0, totalReferences: plan.localReferences + plan.cosReferences + plan.externalReferences, processedReferences: 0,
			success: 0, failed: 0, cancelled: 0, deduped: 0, cancelling: false, failures: [...plan.failures], failedNotes: plan.failures.length, uncommittedCount: 0, uploadedObjectCount: 0, backupUploadedObjectCount: 0, backupWarningCount: 0, skipped: 0 };
		let cursor = 0, lastProgress = -Infinity;
		const emit = (force = false): void => {
			report.cancelling = this.token.cancelled;
			if (force || Date.now() - lastProgress >= 150) { lastProgress = Date.now(); onProgress({ ...report }); }
		};
		const add = (result: NoteResult, plannedReferences: number): void => {
			if (!result.excluded) report.totalReferences += result.referenceCount - plannedReferences;
			report.success += result.uploadedCount + result.downloadedCount; report.failed += result.failedCount;
			report.cancelled += result.cancelledCount; report.failures.push(...result.failures); report.uncommittedCount += result.uncommittedCount;
		};
		emit(true);
		await Promise.all(Array.from({ length: Math.min(count, plan.notes.length) }, async () => {
			while (!this.token.cancelled) {
				const item = plan.notes[cursor++]; if (!item) break;
				try {
					const result = await this.service.run(item.note, { direction: plan.direction, includeExternalImages: true, token: this.token, limiter, statistics, cleanup, permanentConfirmed,
						onProgress: () => { report.processedReferences++; emit(); } });
					add(result, item.references); if (result.excluded) report.skipped += item.references;
				} catch (error) {
					report.failedNotes++;
					if (error instanceof NoteCommitError) add(error.result, item.references);
					else { report.failed += item.references; report.failures.push(failureFor(error, item.note, undefined, 'commit')); }
				}
				report.processedNotes++; report.deduped = statistics.snapshot().dedupedCount; emit();
			}
		}));
		for (const item of plan.notes.slice(Math.min(cursor, plan.notes.length))) report.cancelled += item.references;
		report.failures.push(...await cleanup.flush(this.service.settings, () => this.token.cancelled, permanentConfirmed));
		Object.assign(report, { uploadedObjectCount: statistics.snapshot().uploadedObjectCount, backupUploadedObjectCount: statistics.snapshot().backupUploadedObjectCount, backupWarningCount: statistics.snapshot().backupWarningCount });
		emit(true); return report;
	}
}
export function formatBatchPlan(plan: BatchPlan): string {
	return `处理 ${plan.notes.length} 篇笔记；本地引用 ${plan.localReferences}，COS 引用 ${plan.cosReferences}，外链图片 ${plan.externalReferences}；预计唯一资源 ${plan.uniqueResources}；已知 ${plan.knownBytes} 字节，${plan.unknownSizes} 项体量未知；规则排除 ${plan.excludedNotes} 篇，备份笔记跳过 ${plan.backupNotes} 篇；可预判去重命中：${plan.predictableHits ?? '未知（执行时在线验证）'}；读取失败 ${plan.failures.length} 篇。\n${plan.policy}`;
}
export function formatBatchReport(report: BatchReport): string {
	return redactReport(`成功改链 ${report.success} 个引用；失败 ${report.failed}；读取/处理失败笔记 ${report.failedNotes}；取消 ${report.cancelled}；跳过 ${report.skipped}；去重 ${report.deduped}；主桶新建 ${report.uploadedObjectCount}，备份新建 ${report.backupUploadedObjectCount}；已上传未提交资源 ${report.uncommittedCount}；备份警告 ${report.backupWarningCount}。\n${report.failures.map(f => `${f.notePath ?? ''}${f.line ? `:${f.line}` : ''}\t${f.stage}\t${f.raw ?? f.key ?? ''}\t${f.key ?? ''}\t${f.httpStatus ?? ''}\t${f.code}: ${f.reason}`).join('\n')}\n失败/取消保留原文，可重跑；备份 warn 已改链项需按失败 key 针对性补备份。`);
}
