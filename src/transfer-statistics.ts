import type { TargetRole, UploadResult } from './types';

/** 网络对象数与已落盘引用数分开；一次批量可跨笔记共享，唯一资源不重复计数。 */
export class TransferStatistics {
	constructor(private readonly aggregate?: TransferStatistics) { }
	private uploadedObjectCount = 0;
	private backupUploadedObjectCount = 0;
	private uploadedCount = 0;
	private dedupedReferenceCount = 0;
	private backupWarningCount = 0;
	private readonly deduped = new Set<string>();
	recordPut = (role: TargetRole): void => { if (role === 'primary') this.uploadedObjectCount++; else this.backupUploadedObjectCount++; this.aggregate?.recordPut(role); };
	recordCommitted(result: UploadResult): void {
		this.aggregate?.recordCommitted(result);
		this.uploadedCount++;
		if (result.source === 'deduped') {
			this.dedupedReferenceCount++;
			this.deduped.add(JSON.stringify([result.object.bucket, result.object.region, result.object.prefix, result.md5, result.size]));
		}
		if (result.backup.status === 'failed') this.backupWarningCount++;
	}
	snapshot() {
		return { uploadedCount: this.uploadedCount, uploadedObjectCount: this.uploadedObjectCount,
			backupUploadedObjectCount: this.backupUploadedObjectCount, dedupedCount: this.deduped.size,
			dedupedReferenceCount: this.dedupedReferenceCount, backupWarningCount: this.backupWarningCount };
	}
}
