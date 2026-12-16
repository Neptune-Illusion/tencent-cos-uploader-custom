import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { md5ArrayBuffer, md5Base64ToHex, md5Blob, md5HexToBase64, normalizeETag } from '../src/hash';

describe('incremental browser MD5', () => {
	it.each([
		['', 'd41d8cd98f00b204e9800998ecf8427e'], ['a', '0cc175b9c0f1b6a831c399e269772661'],
		['abc', '900150983cd24fb0d6963f7d28e17f72'], ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
	])('标准向量 %j', async (input, expected) => {
		expect(await md5ArrayBuffer(new TextEncoder().encode(input).buffer)).toBe(expected);
		expect(await md5Blob(new Blob([input]))).toBe(expected);
	});
	it.each([63, 64, 65, 2 * 1024 * 1024, 2 * 1024 * 1024 + 1])('分块边界 %d 对照独立 Node MD5', async (size) => {
		const bytes = Uint8Array.from({ length: size }, (_, index) => index % 251);
		const expected = createHash('md5').update(bytes).digest('hex');
		expect(await md5ArrayBuffer(bytes.buffer)).toBe(expected);
		expect(await md5Blob(new Blob([bytes]))).toBe(expected);
	});
	it('块间检查取消，零字节也检查', async () => {
		const cancel = { throwIfCancelled: vi.fn().mockImplementationOnce(() => undefined).mockImplementation(() => { throw new Error('cancelled'); }) };
		await expect(md5ArrayBuffer(new ArrayBuffer(2 * 1024 * 1024 + 1), cancel)).rejects.toThrow('cancelled');
		await expect(md5ArrayBuffer(new ArrayBuffer(0), cancel)).rejects.toThrow('cancelled');
	});
	it('ETag 引号/大小写、弱/分片，摘要 hex/base64 往返', () => {
		const md5 = '900150983cd24fb0d6963f7d28e17f72';
		expect(normalizeETag(`"${md5.toUpperCase()}"`)).toBe(md5);
		expect(normalizeETag(`W/"${md5}"`)).toBeNull();
		expect(normalizeETag(`${md5}-2`)).toBeNull();
		expect(md5Base64ToHex(md5HexToBase64(md5))).toBe(md5);
		expect(() => md5Base64ToHex('YQ==')).toThrow();
	});
});
