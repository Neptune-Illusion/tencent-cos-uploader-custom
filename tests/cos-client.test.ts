import { describe, expect, it, vi } from 'vitest';
import { CosClient, type RequestAdapter } from '../src/cos-client';
import { DEFAULT_SETTINGS } from '../src/types';

describe('CosClient transport boundary', () => {
	it('PUT / HEAD / GET 请求带方法签名；Host 只参与签名、禁止覆盖和 MD5 实际发送', async () => {
		const request = vi.fn<RequestAdapter>().mockResolvedValue({ status: 200, headers: { ETag: ' ABC ' }, bytes: new ArrayBuffer(0) });
		const client = new CosClient({
			...DEFAULT_SETTINGS, bucket: 'b-125', region: 'ap-beijing',
			customDomain: 'https://cdn.example.com', allowCustomCdnDomain: true
		}, { secretId: 'id', secretKey: 'key' }, request);
		const md5 = '8d777f385d3dfec8815d20f7496026dc';
		const bytes = new TextEncoder().encode('data').buffer;
		await client.putObject('中/a (b)%20.png', bytes, 'image/png', md5);
		const response = await client.headObject('中/a (b)%20.png');
		await client.getObject('中/a (b)%20.png');
		request.mockResolvedValueOnce({ status: 200, headers: {}, bytes: new TextEncoder().encode('<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>').buffer })
			.mockResolvedValueOnce({ status: 204, headers: { 'x-cos-delete-marker': 'true', 'x-cos-version-id': 'marker' }, bytes: new ArrayBuffer(0) });
		await client.deleteObject('中/a (b)%20.png', () => undefined);
		expect(response.headers.etag).toBe('ABC');
		expect(request.mock.calls.map(([params]) => params.method)).toEqual(['PUT', 'HEAD', 'GET', 'GET', 'DELETE']);
		expect(request.mock.calls[3][0].url).toMatch(/\/\?versioning=$/);
		for (const [params] of request.mock.calls.filter((_, i) => i !== 3)) {
			expect(params.url).toBe('https://b-125.cos.ap-beijing.myqcloud.com/中/a%20%28b%29%2520.png');
			expect(params.headers).not.toHaveProperty('Host');
		}
		const [put, head, get] = request.mock.calls.map(([params]) => params);
		expect(put.body).toBe(bytes);
		expect(put.headers).toMatchObject({
			'Content-Type': 'image/png', 'x-cos-forbid-overwrite': 'true', 'x-cos-meta-content-md5': md5,
			'Content-MD5': 'jXd/OF09/siBXSD3SWAm3A=='
		});
		expect(head.headers?.Authorization).not.toBe(get.headers?.Authorization);
	});
	it('列举拒绝只影响 list 能力；错误不回显请求凭据、签名或服务端内容', async () => {
		const request = vi.fn<RequestAdapter>().mockResolvedValue({ status: 403, headers: {}, bytes: new ArrayBuffer(0) });
		const client = new CosClient({ ...DEFAULT_SETTINGS, bucket: 'b-125', region: 'ap-beijing' }, { secretId: 'id', secretKey: 'sensitive-key' }, request);
		await expect(client.testCapabilities()).resolves.toEqual({ list: 'denied', read: 'unknown', write: 'unknown' });
		request.mockRejectedValueOnce(new Error('sensitive-key q-sign-secret'));
		await expect(client.headObject('a')).rejects.toThrow('网络请求异常');
	});
	it('缺少明确启用的版本保护时禁止 DELETE', async () => {
		for (const xml of ['', '<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>', '<Error><Status>Enabled</Status></Error>']) {
			const request = vi.fn<RequestAdapter>().mockResolvedValue({ status: 200, headers: {}, bytes: new TextEncoder().encode(xml).buffer });
			const client = new CosClient({ ...DEFAULT_SETTINGS, bucket: 'b-125', region: 'ap-beijing' }, { secretId: 'id', secretKey: 'secret' }, request);
			await expect(client.deleteObject('a.png', () => undefined)).rejects.toThrow('版本');
			expect(request.mock.calls.map(([req]) => req.method)).toEqual(['GET']);
		}
	});
});
