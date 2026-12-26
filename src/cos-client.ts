import COS from 'cos-js-sdk-v5';
import { requestUrl, type RequestUrlParam } from 'obsidian';
import { buildPublicUrl, defaultObjectOrigin, resolveObjectOrigin, type DomainTarget } from './domain-policy';
import { encodeKeyForMarkdown } from './naming';
import { md5HexToBase64 } from './hash';
import { hasControlCharacters } from './utils';
import type { Credentials, TencentCosSettings } from './types';

export interface ObjectResponse {
	status: number;
	headers: Record<string, string>;
	bytes: ArrayBuffer;
}
export interface PutReceipt extends ObjectResponse { key: string; size: number }
export interface ListedObject { key: string; size: number; etag?: string }
export interface ObjectsPage { objects: ListedObject[]; truncated: boolean; nextMarker?: string }

/** 使用 SDK 自带 XML 解析器（浏览器可用），保留 key 中的实体、中文和空格。 */
export function parseObjectsPage(bytes: ArrayBuffer): ObjectsPage {
	const xml = new TextDecoder().decode(bytes);
	const sdk = COS as unknown as { util: { xml2json(xml: string): unknown } };
	const parsed = sdk.util.xml2json(xml);
	const child = (value: unknown, name: string): unknown => {
		if (!value || typeof value !== 'object') return undefined;
		const entry = Object.entries(value).find(([key]) => key.split(':').pop() === name);
		return entry?.[1];
	};
	const root = child(parsed, 'ListBucketResult');
	const truncated = child(root, 'IsTruncated');
	if (truncated !== 'true' && truncated !== 'false' && truncated !== true && truncated !== false) throw new Error('COS 列举响应无效');
	const contents = child(root, 'Contents');
	const objects = (contents === undefined ? [] : Array.isArray(contents) ? contents : [contents]).map((item) => {
		const key = child(item, 'Key'), size = child(item, 'Size'), etag = child(item, 'ETag');
		if (typeof key !== 'string' || !/^\d+$/.test(String(size)) || !Number.isSafeInteger(Number(size))) throw new Error('COS 列举对象无效');
		return { key, size: Number(size), ...(typeof etag === 'string' ? { etag } : {}) };
	});
	const marker = child(root, 'NextMarker');
	return { objects, truncated: String(truncated) === 'true', nextMarker: typeof marker === 'string' && marker ? marker : undefined };
}
export interface ObjectTransport {
	headObject(key: string): Promise<ObjectResponse>;
	getObject(key: string, maximumBytes?: number): Promise<ObjectResponse>;
}
export type CosTarget = DomainTarget & Pick<TencentCosSettings, 'publicRead' | 'expiration'> & { prefix?: string };
export type RequestAdapter = (request: RequestUrlParam) => Promise<ObjectResponse>;

export function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value.trim()]));
}

function assertObjectKey(key: string): void {
	if (!key || /\\/.test(key) || hasControlCharacters(key) ||
		key.split('/').some((part) => !part || part === '.' || part === '..') || new TextEncoder().encode(key).byteLength > 1024) {
		throw new Error('COS 对象路径无效');
	}
}

export class CosRequestError extends Error {
	constructor(readonly stage: string, readonly httpStatus?: number) {
		super(httpStatus === undefined ? `COS ${stage}失败：网络请求异常` : `COS ${stage}失败 [HTTP ${httpStatus}]`);
	}
}
export const requestAdapter: RequestAdapter = async (params) => {
	const result = await requestUrl({ ...params, throw: false });
	return { status: result.status, headers: normalizeHeaders(result.headers), bytes: result.arrayBuffer };
};

/** 对象读写一律使用规范 HTTPS 桶域名，绝不向 CDN 发送 Authorization。 */
export class CosClient implements ObjectTransport {
	private readonly cos: COS;
	constructor(readonly target: CosTarget, private readonly credentials: Credentials,
		private readonly request: RequestAdapter = requestAdapter,
		private readonly warn: (message: string) => void = () => undefined) {
		try { this.cos = new COS({ SecretId: credentials.secretId, SecretKey: credentials.secretKey, Protocol: 'https:' }); }
  catch { throw new Error('COS 客户端初始化失败，请检查凭据及配置'); }
	}
	private async send(method: 'PUT' | 'GET' | 'HEAD' | 'DELETE', key: string, options: { bytes?: ArrayBuffer; headers?: Record<string, string>; query?: Record<string, string> } = {}): Promise<ObjectResponse> {
		if (key || !options.query) assertObjectKey(key);
		const origin = defaultObjectOrigin(this.target);
		const pathname = `/${key}`;
		const headers = options.headers ?? {};
		try {
			// SDK 实现支持 HEAD，当前声明的 Method 联合类型遗漏此值。
			const signParams = {
				SecretId: this.credentials.secretId, SecretKey: this.credentials.secretKey,
				Method: method.toLowerCase(), Pathname: pathname, Headers: { Host: new URL(origin).host, ...headers }, Query: options.query
			};
			const authorization = COS.getAuthorization(signParams as Parameters<typeof COS.getAuthorization>[0]);
			const query = new URLSearchParams(options.query).toString();
			const result = await this.request({
				url: `${origin}/${encodeKeyForMarkdown(key)}${query ? `?${query}` : ''}`, method,
				headers: { ...headers, Authorization: authorization }, ...(options.bytes ? { body: options.bytes, contentType: headers['Content-Type'] } : {}), throw: false
			});
			return { ...result, headers: normalizeHeaders(result.headers) };
		} catch { throw new CosRequestError(method === 'PUT' ? '上传' : method === 'HEAD' ? '校验' : method === 'DELETE' ? '删除' : '下载'); }
	}
	async putObject(key: string, bytes: ArrayBuffer, contentType: string, md5: string): Promise<PutReceipt> {
		const result = await this.send('PUT', key, {
			bytes, headers: {
				'Content-Type': contentType,
				'Content-MD5': md5HexToBase64(md5), 'x-cos-meta-content-md5': md5, 'x-cos-forbid-overwrite': 'true'
			}
		});
		if (result.status !== 200) throw new CosRequestError('上传', result.status);
		return { ...result, key, size: bytes.byteLength };
	}
	headObject(key: string): Promise<ObjectResponse> { return this.send('HEAD', key); }
	async assertVersioning(): Promise<void> {
		const result = await this.send('GET', '', { query: { versioning: '' } });
		// Accept only the canonical COS response, not a substring, duplicate status or error document.
		const enabled = /^\s*(?:<\?xml\s+[^?]+\?>\s*)?<VersioningConfiguration(?:\s+xmlns="[^"<>]+")?\s*>\s*<Status>\s*Enabled\s*<\/Status>\s*<\/VersioningConfiguration>\s*$/;
		if (result.status !== 200 || !enabled.test(new TextDecoder().decode(result.bytes))) throw new Error('未验证主桶版本控制已启用，禁止回收');
	}
	async deleteObject(key: string, guard: () => void = () => undefined): Promise<ObjectResponse> {
		assertObjectKey(key);
		const origin = defaultObjectOrigin(this.target);
		await this.assertVersioning();
		guard();
		if (origin !== defaultObjectOrigin(this.target)) throw new Error('主桶配置已变化');
		// No versionId: create a delete marker, never remove an existing version.
		const response = await this.send('DELETE', key);
		if (response.status !== 204) throw new CosRequestError('删除', response.status);
		const version = response.headers['x-cos-version-id'];
		if (response.headers['x-cos-delete-marker'] !== 'true' || !version || version === 'null') throw new Error('未确认版本删除标记，请检查主桶');
		return response;
	}
	async getObject(key: string, maximumBytes?: number): Promise<ObjectResponse> {
		const response = await this.send('GET', key);
		if (maximumBytes !== undefined && response.bytes.byteLength > maximumBytes) throw new Error('COS 校验失败：回读内容超过允许大小');
		return response;
	}
	listObjectsPage(prefix: string, marker = '', maxKeys = 500): Promise<ObjectResponse> {
		return this.send('GET', '', { query: { prefix, marker, 'max-keys': String(maxKeys) } });
	}
	async testCapabilities(): Promise<{ list: 'ok' | 'denied' | 'unknown'; read: 'unknown'; write: 'unknown' }> {
		try {
			const response = await this.listObjectsPage('', '', 1);
			return { list: response.status === 200 ? 'ok' : response.status === 403 ? 'denied' : 'unknown', read: 'unknown', write: 'unknown' };
		} catch { return { list: 'unknown', read: 'unknown', write: 'unknown' }; }
	}
	signObjectUrl(key: string): Promise<string> {
		assertObjectKey(key);
		if (this.target.publicRead) return Promise.resolve(buildPublicUrl(this.target, key, this.warn));
		const origin = resolveObjectOrigin(this.target, this.warn);
		return new Promise((resolve, reject) => {
   try {
			this.cos.getObjectUrl({
				Bucket: this.target.bucket, Region: this.target.region, Key: key, Sign: true,
				Expires: this.target.expiration, Query: { 'response-content-disposition': 'inline' }
			}, (error, data) => {
				if (error) { reject(new Error('COS 签名失败，请检查凭据及配置')); return; }
				try {
					// 路径基于原 key 只编码一次；query 由 SDK 在签名前构造。
					const query = new URL(data.Url).search;
					resolve(`${origin}/${encodeKeyForMarkdown(key)}${query}`);
				} catch { reject(new Error('COS 签名返回无效 URL')); }
			});
   } catch { reject(new Error('COS 签名失败，请检查凭据及配置')); }
		});
	}
}
