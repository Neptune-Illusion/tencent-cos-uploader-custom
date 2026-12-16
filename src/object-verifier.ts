import { normalizeHeaders, type ObjectResponse, type ObjectTransport } from './cos-client';
import { md5ArrayBuffer, md5Base64ToHex, normalizeETag } from './hash';
import type { DownloadResult } from './types';

/** requestUrl 不能流式限流。只在本地长度已知且不超过预算时允许整对象回读。 */
export const MAX_VERIFY_READBACK_BYTES = 64 * 1024 * 1024;

export function contentLength(headers: Record<string, string>): number | null {
	const value = normalizeHeaders(headers)['content-length'];
	if (value === undefined) return null;
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('完整性校验失败：Content-Length 无效');
	return Number(value);
}
function assertStatus(response: ObjectResponse): void {
	if (response.status !== 200) throw new Error(`完整性校验失败 [HTTP ${response.status}]`);
}
function assertLength(headers: Record<string, string>, expected: number): void {
	const size = contentLength(headers);
	if (size !== null && size !== expected) throw new Error('完整性校验失败：文件长度不符');
}
function expectedDigests(headers: Record<string, string>): string[] {
	const normalized = normalizeHeaders(headers);
	const digests: string[] = [];
	const etag = normalizeETag(normalized.etag);
	if (etag) digests.push(etag);
	if (normalized['content-md5']) digests.push(md5Base64ToHex(normalized['content-md5']));
	if (normalized['x-cos-meta-content-md5']) {
		const md5 = normalized['x-cos-meta-content-md5'];
		if (!/^[a-f0-9]{32}$/i.test(md5)) throw new Error('完整性校验失败：对象 MD5 元数据无效');
		digests.push(md5.toLowerCase());
	}
	return digests;
}

export async function verifyDownloadedBytes(response: ObjectResponse, verify = true): Promise<DownloadResult> {
	assertStatus(response);
	assertLength(response.headers, response.bytes.byteLength);
	const md5 = await md5ArrayBuffer(response.bytes);
	if (verify) {
		const digests = expectedDigests(response.headers);
		if (!digests.length) throw new Error('完整性校验失败：无法取得可验证摘要');
		if (digests.some((digest) => digest !== md5)) throw new Error('完整性校验失败：MD5 不符');
	}
	return { bytes: response.bytes, headers: normalizeHeaders(response.headers), md5, size: response.bytes.byteLength, verification: verify ? 'verified' : 'skipped' };
}

export class ObjectVerifier {
	constructor(private readonly transport: ObjectTransport, private readonly readbackBudget = MAX_VERIFY_READBACK_BYTES) { }
	async verifyUploadedObject(key: string, expected: { size: number; md5: string }): Promise<'verified'> {
		const head = await this.transport.headObject(key);
		if (head.status !== 405 && head.status !== 501) {
			assertStatus(head);
			assertLength(head.headers, expected.size);
			const digests = expectedDigests(head.headers);
			if (digests.some((digest) => digest !== expected.md5)) throw new Error('完整性校验失败：MD5 不符');
			const etag = normalizeETag(normalizeHeaders(head.headers).etag);
			if (contentLength(head.headers) !== null && etag === expected.md5) return 'verified';
		}
		if (expected.size > this.readbackBudget) throw new Error('完整性校验失败：对象超过完整回读内存预算');
		const readback = await this.transport.getObject(key, expected.size);
		assertStatus(readback);
		assertLength(readback.headers, expected.size);
		if (readback.bytes.byteLength !== expected.size) throw new Error('完整性校验失败：回读长度不符');
		const result = await md5ArrayBuffer(readback.bytes);
		if (result !== expected.md5 || expectedDigests(readback.headers).some((digest) => digest !== result)) throw new Error('完整性校验失败：回读 MD5 不符');
		return 'verified';
	}
}
