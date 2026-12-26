export interface EncryptedSecret {
	ciphertext: string;
	iv: string;
	salt: string;
	iterations: number;
}
export type TargetRole = 'primary' | 'backup';
export type VerificationState = 'verified' | 'skipped';
export interface Credentials { secretId: string; secretKey: string }
export interface ObjectRef {
	bucket: string; region: string; prefix: string; key: string; relativeKey: string;
}
export interface PreparedAsset {
	bytes: ArrayBuffer; filename: string; extension: string; contentType: string;
	md5: string; size: number; sourcePath?: string; sourceMd5?: string; warnings: string[];
	transformed?: boolean;
}
export interface TransferFailure {
	notePath?: string; line?: number; raw?: string; key?: string;
	stage: 'resolve' | 'prepare' | 'upload' | 'verify' | 'backup' | 'download' | 'commit' | 'delete';
	code: string; httpStatus?: number; reason: string; target: TargetRole;
}
export interface DownloadResult {
	bytes: ArrayBuffer; headers: Record<string, string>; md5: string;
	size: number; verification: VerificationState;
}

/** 插件持久化设置 */
export interface TencentCosSettings {
	settingsVersion: number;
	verifyAfterUpload: boolean;
	dedupeByHash: boolean;
	batchConcurrency: number;
	excludedFolders: string;
	excludedTags: string;
	deleteMode: 'trash' | 'permanent';
	enableBackupBucket: boolean;
	backupBucket: string;
	backupRegion: string;
	backupPrefix: string;
	backupSecretId: string;
	backupSecretKey: string;
	backupCustomDomain: string;
	backupFailurePolicy: 'warn' | 'abort';
	compressImages: boolean;
	imageQuality: number;
	convertToWebp: boolean;
	maxImageWidth: number;
	maxImageHeight: number;
	watermarkEnabled: boolean;
	watermarkText: string;
	watermarkOpacity: number;
	watermarkPosition: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
	allowCustomCdnDomain: boolean;
	encryptSecretKey: boolean;
	secretKeyEncrypted: EncryptedSecret | null;
	backupSecretKeyEncrypted: EncryptedSecret | null;
	secretId: string;
	secretKey: string;
	bucket: string;
	region: string;
	/** 对象存储路径前缀（不含首尾斜杠） */
	prefix: string;
	/** 签名 URL 有效期（秒） */
	expiration: number;
	publicRead: boolean;
	enableCustomNaming: boolean;
	enableFileUpload: boolean;
	/** 允许上传的非图片扩展名，英文逗号分隔 */
	allowedFileExtensions: string;
	customDomain: string;
	manualUploadMode: boolean;
	namingPattern: string;
	deleteLocalAfterUpload: boolean;
	/** 云端对象仅进入 COS 原生回收站，不直接永久删除。 */
	autoRecycleCos: boolean;
	recycleOnLinkRemoval: boolean;
	recycleOnNoteDelete: boolean;
	/** 云端回收等待时间（秒），范围 0–86400。 */
	recycleDelaySeconds: number;
}

export const DEFAULT_SETTINGS: TencentCosSettings = {
	settingsVersion: 1,
	verifyAfterUpload: true, dedupeByHash: true, batchConcurrency: 3,
	excludedFolders: '', excludedTags: '', deleteMode: 'trash',
	enableBackupBucket: false, backupBucket: '', backupRegion: '', backupPrefix: '',
	backupSecretId: '', backupSecretKey: '', backupCustomDomain: '', backupFailurePolicy: 'warn',
	compressImages: false, imageQuality: 85, convertToWebp: false,
	maxImageWidth: 0, maxImageHeight: 0, watermarkEnabled: false, watermarkText: '',
	watermarkOpacity: 0.35, watermarkPosition: 'bottom-right',
	allowCustomCdnDomain: false, encryptSecretKey: false,
	secretKeyEncrypted: null, backupSecretKeyEncrypted: null,
	secretId: '',
	secretKey: '',
	bucket: '',
	region: '',
	prefix: '',
	expiration: 12 * 30 * 24 * 60 * 60,
	publicRead: false,
	enableCustomNaming: false,
	enableFileUpload: false,
	allowedFileExtensions:
		'pdf,mp3,mp4,wav,doc,docx,xls,xlsx,ppt,pptx,zip,mov,webm',
	customDomain: '',
	manualUploadMode: false,
	namingPattern: '{notename}-{timestamp}-{counter}',
	deleteLocalAfterUpload: false,
	autoRecycleCos: true,
	recycleOnLinkRemoval: true,
	recycleOnNoteDelete: true,
	recycleDelaySeconds: 10,
};

/** 上传时用于命名模板的笔记上下文 */
export interface NoteContext {
	noteName: string;
	notePath: string;
	folderPath?: string;
	vaultName?: string;
}

/** 单个文件上传结果 */
export interface UploadResult {
	url: string;
	displayName: string;
	object: ObjectRef;
	md5: string;
	size: number;
	source: 'uploaded' | 'deduped';
	/** 原图快照，后续删除保护不能与处理后 MD5 比较。 */
	sourceMd5?: string;
	verification: VerificationState;
	backup: { status: 'disabled' | 'uploaded' | 'deduped' | 'failed'; object?: ObjectRef; error?: TransferFailure };
	warnings: string[];
}

/** 从 Markdown 文本中解析出的附件链接 */
export interface AttachmentLink {
	/** 原始匹配文本，用于替换 */
	raw: string;
	path: string;
	alt: string;
	isImage: boolean;
	isExternal: boolean;
}

/** 单个笔记中附件处理的统计 */
export interface SyncStats {
	uploadedCount: number;
	failedCount: number;
	uploadedObjectCount: number;
	backupUploadedObjectCount: number;
	dedupedCount: number;
	dedupedReferenceCount: number;
	backupWarningCount: number;
}
