import { CosClient, CosRequestError, type CosTarget, type RequestAdapter } from './cos-client';
import { parseConfiguredCosUrl } from './domain-policy';
import { DedupeIndex, scopeId, type IndexedTransfer } from './dedupe-index';
import { ImagePipeline } from './image-pipeline';
import { buildObjectKey, renderNamingPattern, sanitizeObjectPath } from './naming';
import { ObjectVerifier, verifyDownloadedBytes } from './object-verifier';
import type { Credentials, DownloadResult, NoteContext, PreparedAsset, TargetRole, TencentCosSettings, UploadResult } from './types';
import { stripExtension } from './utils';

export interface UploadOptions {
	signal?: AbortSignal;
	onPut?: (target: TargetRole) => void;
}
export interface UploaderDependencies {
	credentials?: (role?: TargetRole) => Credentials;
	request?: RequestAdapter;
	warn?: (message: string) => void;
	index?: DedupeIndex;
	imagePipeline?: Pick<ImagePipeline, 'prepare'>;
}

/** 最终字节只准备一次，主备共享；配置与两组凭据在异步处理前冻结。 */
export class TencentCosUploader {
	private readonly noteCounters = new Map<string, number>();
	private readonly index: DedupeIndex;
	constructor(private readonly settings: TencentCosSettings, private readonly dependencies: UploaderDependencies = {}) {
		const credentials = this.credentials();
		if (!credentials.secretId || !credentials.secretKey) throw new Error('请先配置腾讯云 SecretId 和 SecretKey');
		this.index = dependencies.index ?? new DedupeIndex(undefined, undefined, dependencies.warn);
	}
	private credentials(role: TargetRole = 'primary', settings = this.settings): Credentials {
		if (this.dependencies.credentials) return { ...this.dependencies.credentials(role) };
		if (role === 'backup' && (settings.backupSecretId || settings.backupSecretKey || settings.backupSecretKeyEncrypted)) {
			if (!settings.backupSecretId || !settings.backupSecretKey) throw new Error('备份账号 SecretId 和 SecretKey 必须同时填写且已解锁');
			return { secretId: settings.backupSecretId, secretKey: settings.backupSecretKey };
		}
		return { secretId: settings.secretId, secretKey: settings.secretKey };
	}
	private client(settings: CosTarget = { ...this.settings }, warnings?: string[], credentials = this.credentials()): CosClient {
		return new CosClient(settings, credentials, this.dependencies.request, (message) => {
			warnings?.push(message); this.dependencies.warn?.(message);
		});
	}
	async testCapabilities() { return this.client().testCapabilities(); }
	async testConnection(): Promise<boolean> { return (await this.testCapabilities()).list === 'ok'; }
	async rebuildDedupeIndex(signal?: AbortSignal): Promise<void> {
		const settings = { ...this.settings }, primary = this.credentials();
		await this.index.invalidate(settings);
		await this.index.ensureScopeIndexed(settings, this.client(settings, undefined, primary), signal);
		if (settings.enableBackupBucket) {
			const backup = this.backupTarget(settings), credentials = this.credentials('backup', settings);
			await this.index.invalidate(backup);
			await this.index.ensureScopeIndexed(backup, this.client(backup, undefined, credentials), signal);
		}
	}
	private backupTarget(settings: TencentCosSettings): CosTarget & { prefix: string } {
		if (!settings.backupBucket || !settings.backupRegion) throw new Error('备份桶 Bucket 和 Region 未配置完整');
		return { bucket: settings.backupBucket, region: settings.backupRegion, prefix: settings.backupPrefix,
			customDomain: settings.backupCustomDomain, allowCustomCdnDomain: settings.allowCustomCdnDomain,
			publicRead: settings.publicRead, expiration: settings.expiration };
	}
	private relativeKey(asset: PreparedAsset, settings: TencentCosSettings, note?: NoteContext): string {
		let relativeKey: string;
		if (settings.enableCustomNaming && note) {
			const counter = (this.noteCounters.get(note.notePath) ?? 0) + 1;
			relativeKey = renderNamingPattern(settings.namingPattern, { filename: asset.filename, extension: asset.extension, note, md5: asset.md5, counter });
		} else relativeKey = sanitizeObjectPath(`${Date.now()}-${asset.filename.replace(/\s+/g, '-')}`);
		if (asset.transformed) relativeKey = relativeKey.replace(/\.[^./]+$/, '') + `.${asset.extension}`;
		return relativeKey;
	}
	private async put(client: CosClient, asset: PreparedAsset, relative: string, verify: boolean, role: TargetRole, options: UploadOptions & { beforePrimaryPut?: () => void }): Promise<IndexedTransfer> {
		let relativeKey = relative;
		for (let attempt = 0; ; attempt++) {
			const key = buildObjectKey(client.target.prefix ?? '', relativeKey);
			if (attempt === 0 && role === 'primary') options.beforePrimaryPut?.();
			try { await client.putObject(key, asset.bytes, asset.contentType, asset.md5); options.onPut?.(role); }
			catch (error) {
				if (role === 'backup' || !(error instanceof CosRequestError) || error.httpStatus !== 409 || attempt >= 3) throw error;
				const suffix = `-${Math.random().toString(36).slice(2, 12)}-${Date.now().toString(36)}`;
				relativeKey = relativeKey.replace(/(\.[^./]+)?$/, (ext) => `${suffix}${ext}`);
				continue;
			}
			const verification = verify ? await new ObjectVerifier(client).verifyUploadedObject(key, asset) : 'skipped';
			return { object: { bucket: client.target.bucket, region: client.target.region, prefix: sanitizeObjectPath(client.target.prefix ?? ''), key, relativeKey }, source: 'uploaded', verification };
		}
	}
	async uploadFile(file: File, note?: NoteContext, options: UploadOptions = {}): Promise<UploadResult> {
		const settings = { ...this.settings }, credentials = this.credentials();
		if (!settings.bucket || !settings.region) throw new Error('请先配置存储桶和地域信息');
		let backupTarget: (CosTarget & { prefix: string }) | undefined, backupCredentials: Credentials | undefined, backupError: Error | undefined;
		if (settings.enableBackupBucket) {
			try { backupTarget = this.backupTarget(settings); backupCredentials = this.credentials('backup', settings); }
			catch (error) { backupError = error instanceof Error ? error : new Error('备份配置无效'); }
		}
		const asset = await (this.dependencies.imagePipeline ?? new ImagePipeline()).prepare(file, settings, options.signal);
		const warnings = [...asset.warnings];
		for (const message of warnings) this.dependencies.warn?.(message);
		const client = this.client(settings, warnings, credentials);
		const upload = () => {
			const relative = this.relativeKey(asset, settings, note);
			return this.put(client, asset, relative, settings.verifyAfterUpload, 'primary', { ...options, beforePrimaryPut: () => {
				if (settings.enableCustomNaming && note) this.noteCounters.set(note.notePath, (this.noteCounters.get(note.notePath) ?? 0) + 1);
			} });
		};
		const primary = settings.dedupeByHash ? await this.index.findOrUpload(settings, asset, client, upload, options.signal) : await upload();
		let backup: UploadResult['backup'] = { status: 'disabled' };
		if (settings.enableBackupBucket) {
			try {
				if (backupError) throw backupError;
				const target = backupTarget!, backupClient = this.client(target, warnings, backupCredentials);
				let transferred: IndexedTransfer;
				if (scopeId(target) === scopeId(settings)) {
					await new ObjectVerifier(client).verifyUploadedObject(primary.object.key, asset);
					transferred = { ...primary, source: 'deduped', verification: 'verified' };
					const message = '主备有效目标完全相同，实际没有跨桶冗余'; warnings.push(message); this.dependencies.warn?.(message);
				} else {
					const uploadBackup = () => this.put(backupClient, asset, primary.object.relativeKey, settings.verifyAfterUpload, 'backup', { onPut: options.onPut });
					transferred = settings.dedupeByHash ? await this.index.findOrUpload(target, asset, backupClient, uploadBackup) : await uploadBackup();
				}
				backup = { status: transferred.source, object: transferred.object };
			} catch (error) {
				const reason = error instanceof CosRequestError ? error.message : /^(备份桶|备份账号|完整性校验失败|对象读取权限不足)/.test(String(error instanceof Error ? error.message : '')) ? (error as Error).message : '备份上传或校验失败';
				const failure = { stage: 'backup' as const, code: 'BACKUP_FAILED', reason, target: 'backup' as const, key: backupTarget ? [sanitizeObjectPath(backupTarget.prefix), primary.object.relativeKey].filter(Boolean).join('/') : undefined,
					...(error instanceof CosRequestError ? { httpStatus: error.httpStatus } : {}) };
				if (settings.backupFailurePolicy === 'abort') throw new BackupUploadError(failure, primary.object);
				backup = { status: 'failed', error: failure };
				const message = `备份失败：${reason}；主桶对象 ${primary.object.key}。已有远程链接不会在下次批量上传时自动补备份`;
				warnings.push(message); this.dependencies.warn?.(message);
			}
		}
		return { ...primary, url: await client.signObjectUrl(primary.object.key), displayName: stripExtension(primary.object.key.split('/').pop() ?? primary.object.key),
			md5: asset.md5, size: asset.size, sourceMd5: asset.sourceMd5, backup, warnings };
	}
	/** 兼容现有按前缀下相对路径刷新入口；完整 key 使用 signObjectUrl。 */
	refreshSignedUrl(relativeKey: string): Promise<string> {
		return this.signObjectUrl([sanitizeObjectPath(this.settings.prefix), relativeKey].filter(Boolean).join('/'));
	}
	signObjectUrl(key: string): Promise<string> { return this.client().signObjectUrl(key); }
	async downloadObject(key: string): Promise<DownloadResult> {
		const settings = { ...this.settings };
		const response = await this.client(settings).getObject(key);
		if (response.status !== 200) throw new Error(`COS 下载失败 [HTTP ${response.status}]`);
		return verifyDownloadedBytes(response, settings.verifyAfterUpload);
	}
	isCosUrl(url: string): boolean { return parseConfiguredCosUrl(url, this.settings) !== null; }
	getObjectKeyFromUrl(url: string): string | null { return parseConfiguredCosUrl(url, this.settings)?.key ?? null; }
}

export class BackupUploadError extends Error {
	constructor(readonly failure: NonNullable<UploadResult['backup']['error']>, readonly primaryObject: UploadResult['object']) { super(`备份失败，已保留原文和本地文件：${failure.reason}`); }
}
