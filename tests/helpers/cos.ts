import { vi } from 'vitest';
import { CosClient, type ObjectResponse } from '../../src/cos-client';
import { DEFAULT_SETTINGS, type TencentCosSettings } from '../../src/types';
import { md5ArrayBuffer } from '../../src/hash';
import type { IndexStorage } from '../../src/dedupe-index';

export const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;
export const response = (status = 200, body = new ArrayBuffer(0), headers = {}): ObjectResponse => ({ status, bytes: body, headers });
export const xmlEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function page(items: Array<{ key: string; size: number; etag?: string }>, truncated = false, marker?: string) {
	return response(200, bytes(`<ListBucketResult xmlns="http://cos.example/"><IsTruncated>${truncated}</IsTruncated>${marker ? `<NextMarker>${xmlEscape(marker)}</NextMarker>` : ''}${items.map((item) => `<Contents><Key>${xmlEscape(item.key)}</Key><Size>${item.size}</Size><ETag>${xmlEscape(item.etag ?? '')}</ETag></Contents>`).join('')}</ListBucketResult>`));
}
export function settings(overrides: Partial<TencentCosSettings> = {}): TencentCosSettings {
	return { ...DEFAULT_SETTINGS, secretId: 'primary-id', secretKey: 'primary-key', bucket: 'primary-125', region: 'ap-guangzhou', publicRead: true, ...overrides };
}
export function memoryStorage() {
	const files = new Map<string, string>();
	const adapter: IndexStorage = {
		exists: vi.fn(async (path: string) => files.has(path)),
		read: vi.fn(async (path: string) => files.get(path)!),
		write: vi.fn(async (path: string, value: string) => { files.set(path, value); }),
		rename: vi.fn(async (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); })
	};
	return { files, adapter };
}
export function fakeCos(config = settings()) {
	const objects = new Map<string, { body: ArrayBuffer; etag?: string; metadata?: string; headStatus?: number; getStatus?: number }>();
	const list = vi.fn<(prefix: string, marker: string, host: string) => ObjectResponse | Promise<ObjectResponse>>();
	let listStatus = 200;
	const request = vi.fn(async (params: { url: string; method?: string; body?: string | ArrayBuffer; headers?: Record<string, string> }) => {
		const url = new URL(params.url), key = decodeURIComponent(url.pathname.slice(1)), id = `${url.host}/${key}`;
		if (url.searchParams.has('max-keys')) {
			if (listStatus !== 200) return response(listStatus);
			const custom = await list(url.searchParams.get('prefix')!, url.searchParams.get('marker')!, url.host);
			if (custom) return custom;
			const contents = [...objects.entries()].filter(([name]) => name.startsWith(`${url.host}/${url.searchParams.get('prefix')!}`)).map(([name, value]) => ({ key: name.slice(url.host.length + 1), size: value.body.byteLength, etag: value.etag }));
			return page(contents);
		}
		if (params.method === 'PUT') {
			if (objects.has(id)) return response(409);
			const body = params.body as ArrayBuffer;
			objects.set(id, { body, etag: await md5ArrayBuffer(body) });
			return response();
		}
		const object = objects.get(id);
		if (!object) return response(404);
		return response((params.method === 'HEAD' ? object.headStatus : object.getStatus) ?? 200, params.method === 'HEAD' ? new ArrayBuffer(0) : object.body, {
			'content-length': String(object.body.byteLength), ...(object.etag ? { etag: object.etag } : {}), ...(object.metadata ? { 'x-cos-meta-content-md5': object.metadata } : {})
		});
	});
	const client = new CosClient(config, { secretId: config.secretId, secretKey: config.secretKey }, request);
	return { objects, request, list, client,
		setListStatus(status: number) { listStatus = status; },
		async add(key: string, text: string, etag?: string, host = `${config.bucket}.cos.${config.region}.myqcloud.com`) {
			const body = bytes(text); objects.set(`${host}/${key}`, { body, etag: etag ?? await md5ArrayBuffer(body) });
		},
		puts() { return request.mock.calls.filter(([req]) => req.method === 'PUT'); },
		heads() { return request.mock.calls.filter(([req]) => req.method === 'HEAD'); }
	};
}
