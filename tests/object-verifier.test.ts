import { describe, expect, it, vi } from 'vitest';
import { ObjectVerifier, verifyDownloadedBytes, MAX_VERIFY_READBACK_BYTES } from '../src/object-verifier';
import type { ObjectResponse } from '../src/cos-client';
import { md5HexToBase64 } from '../src/hash';

const md5 = '8d777f385d3dfec8815d20f7496026dc'; // data
const bad = '900150983cd24fb0d6963f7d28e17f72';
const bytes = new TextEncoder().encode('data').buffer;
function response(headers: Record<string, string> = {}, overrides: Partial<ObjectResponse> = {}): ObjectResponse {
	return { status: 200, headers, bytes, ...overrides };
}
function transport(head = response({ 'Content-Length': '4', ETag: `"${md5.toUpperCase()}"` }), get = response()) {
	return { headObject: vi.fn().mockResolvedValue(head), getObject: vi.fn().mockResolvedValue(get) };
}

describe('FR-01 uploaded object proof', () => {
	it('HEAD 大小/强 ETag 验证，通过时不回读', async () => {
		const client = transport();
		await expect(new ObjectVerifier(client).verifyUploadedObject('key', { md5, size: 4 })).resolves.toBe('verified');
		expect(client.getObject).not.toHaveBeenCalled();
	});
	it.each([
		response({ 'content-length': '5', etag: md5 }), response({ 'content-length': '3', etag: md5 }),
		response({ 'content-length': '4', etag: bad }), response({ 'content-length': 'invalid' }),
		response({}, { status: 403 }), response({}, { status: 404 }), response({}, { status: 500 }),
	])('明确错误直接失败，不把错误当 HEAD 不支持', async (head) => {
		const client = transport(head);
		await expect(new ObjectVerifier(client).verifyUploadedObject('key', { md5, size: 4 })).rejects.toThrow();
		expect(client.getObject).not.toHaveBeenCalled();
	});
	it('网络异常直接失败', async () => {
		const client = transport();
		client.headObject.mockRejectedValue(new Error('network'));
		await expect(new ObjectVerifier(client).verifyUploadedObject('key', { md5, size: 4 })).rejects.toThrow('network');
		expect(client.getObject).not.toHaveBeenCalled();
	});
	it.each([
		response({}, { status: 405 }), response({}, { status: 501 }), response(),
		response({ 'content-length': '4', etag: `W/"${md5}"` }), response({ 'content-length': '4', etag: `${md5}-2` }),
	])('HEAD 不支持/缺头/弱或分片 ETag，最多完整回读一次', async (head) => {
		const client = transport(head);
		await expect(new ObjectVerifier(client).verifyUploadedObject('key', { md5, size: 4 })).resolves.toBe('verified');
		expect(client.getObject).toHaveBeenCalledExactlyOnceWith('key', 4);
	});
	it.each([
		response({}, { bytes: new TextEncoder().encode('xxxx').buffer }), response({ 'content-length': '5' }),
		response({}, { status: 206 }), response({}, { status: 403 }), response({}, { bytes: new ArrayBuffer(3) }),
	])('回读长度/摘要/状态错误失败', async (get) => {
		const client = transport(response(), get);
		await expect(new ObjectVerifier(client).verifyUploadedObject('key', { md5, size: 4 })).rejects.toThrow();
		expect(client.getObject).toHaveBeenCalledTimes(1);
	});
	it('零字节有确定 MD5；超预算不回读', async () => {
		const client = transport(response({ 'content-length': '0', etag: 'd41d8cd98f00b204e9800998ecf8427e' }));
		await expect(new ObjectVerifier(client).verifyUploadedObject('empty', { size: 0, md5: 'd41d8cd98f00b204e9800998ecf8427e' })).resolves.toBe('verified');
		client.headObject.mockResolvedValue(response());
		await expect(new ObjectVerifier(client).verifyUploadedObject('large', { size: MAX_VERIFY_READBACK_BYTES + 1, md5 })).rejects.toThrow('预算');
		expect(client.getObject).not.toHaveBeenCalled();
	});
});

describe('FR-01 downloaded bytes', () => {
	it('长度和多个独立摘要全部一致才 verified', async () => {
		const result = await verifyDownloadedBytes(response({ 'CONTENT-LENGTH': '4', ETag: `"${md5}"`, 'Content-MD5': md5HexToBase64(md5) }));
		expect(result).toMatchObject({ bytes, md5, size: 4, verification: 'verified' });
	});
	it.each([
		response({ 'content-length': '3', etag: md5 }), response({ etag: bad }), response({ etag: md5, 'Content-MD5': md5HexToBase64(bad) }),
		response({ etag: `${md5}-2` }), response({}), response({ 'Content-MD5': 'invalid' }),
	])('长度错误、MD5 冲突或缺摘要失败', async (result) => {
		await expect(verifyDownloadedBytes(result)).rejects.toThrow();
	});
	it('分片对象可使用独立元数据；关闭校验仍检查长度/状态', async () => {
		await expect(verifyDownloadedBytes(response({ etag: `${md5}-2`, 'x-cos-meta-content-md5': md5 }))).resolves.toMatchObject({ verification: 'verified' });
		await expect(verifyDownloadedBytes(response(), false)).resolves.toMatchObject({ verification: 'skipped' });
		await expect(verifyDownloadedBytes(response({ 'content-length': '3' }), false)).rejects.toThrow('长度');
		await expect(verifyDownloadedBytes(response({}, { status: 404 }), false)).rejects.toThrow('404');
	});
});
