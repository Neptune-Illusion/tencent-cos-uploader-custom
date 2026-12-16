import { CosClient, CosRequestError, type RequestAdapter } from './cos-client';
import { parseConfiguredCosUrl } from './domain-policy';
import { md5ArrayBuffer } from './hash';
import { buildObjectKey, renderNamingPattern, sanitizeObjectPath } from './naming';
import { ObjectVerifier, verifyDownloadedBytes } from './object-verifier';
import type { Credentials, DownloadResult, NoteContext, TencentCosSettings, UploadResult } from './types';
import { stripExtension } from './utils';

export interface UploaderDependencies {
	credentials?: () => Credentials;
	request?: RequestAdapter;
	warn?: (message: string) => void;
}

/** 门面在每次操作开始冻结配置；后续图片处理、去重、备份复用 prepared 字节。 */
export class TencentCosUploader {
	private readonly noteCounters = new Map<string, number>();
	constructor(private readonly settings: TencentCosSettings, private readonly dependencies: UploaderDependencies = {}) {
		const credentials = this.credentials();
		if (!credentials.secretId || !credentials.secretKey) throw new Error('请先配置腾讯云 SecretId 和 SecretKey');
	}
	private credentials(): Credentials {
		return this.dependencies.credentials?.() ?? { secretId: this.settings.secretId, secretKey: this.settings.secretKey };
	}
	private client(settings = { ...this.settings }, warnings?: string[], credentials = this.credentials()): CosClient {
		return new CosClient(settings, credentials, this.dependencies.request, (message) => {
			warnings?.push(message);
			this.dependencies.warn?.(message);
		});
	}
	async testCapabilities() { return this.client().testCapabilities(); }
	async testConnection(): Promise<boolean> {
		return (await this.testCapabilities()).list === 'ok';
	}
	async uploadFile(file: File, note?: NoteContext): Promise<UploadResult> {
		const settings = { ...this.settings };
		const credentials = this.credentials();
		if (!settings.bucket || !settings.region) throw new Error('请先配置存储桶和地域信息');
		const bytes = await file.arrayBuffer();
		const md5 = await md5ArrayBuffer(bytes);
		const dot = file.name.lastIndexOf('.');
		const extension = dot > 0 ? file.name.slice(dot + 1) : '';
		let relativeKey: string;
		if (settings.enableCustomNaming && note) {
			const counter = (this.noteCounters.get(note.notePath) ?? 0) + 1;
			this.noteCounters.set(note.notePath, counter);
			relativeKey = renderNamingPattern(settings.namingPattern, { filename: file.name, extension, note, md5, counter });
		} else {
			relativeKey = sanitizeObjectPath(`${Date.now()}-${file.name.replace(/\s+/g, '-')}`);
		}
		const warnings: string[] = [];
		const client = this.client(settings, warnings, credentials);
		let key = buildObjectKey(settings.prefix, relativeKey);
		for (let attempt = 0; ; attempt++) {
			try {
				await client.putObject(key, bytes, file.type || 'application/octet-stream', md5);
				break;
			} catch (error) {
				if (!(error instanceof CosRequestError) || error.httpStatus !== 409 || attempt >= 3) throw error;
				// 冲突仅换后缀，不重复递增本篇 counter；服务端禁止覆盖头始终保留。
				const suffix = `-${Math.random().toString(36).slice(2, 12)}-${Date.now().toString(36)}`;
				relativeKey = relativeKey.replace(/(\.[^./]+)?$/, (ext) => `${suffix}${ext}`);
				key = buildObjectKey(settings.prefix, relativeKey);
			}
		}
		const verification = settings.verifyAfterUpload
			? await new ObjectVerifier(client).verifyUploadedObject(key, { size: bytes.byteLength, md5 }) : 'skipped';
		const url = await client.signObjectUrl(key);
		return {
			url, displayName: stripExtension(key.split('/').pop() ?? key),
			object: { bucket: settings.bucket, region: settings.region, prefix: sanitizeObjectPath(settings.prefix), key, relativeKey },
			md5, size: bytes.byteLength, source: 'uploaded', verification,
			backup: { status: 'disabled' }, warnings
		};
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
