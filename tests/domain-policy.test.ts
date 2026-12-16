import { describe, expect, it, vi } from 'vitest';
import { buildPublicUrl, parseConfiguredCosUrl, resolveObjectOrigin, validateCustomDomain } from '../src/domain-policy';
import { DEFAULT_SETTINGS } from '../src/types';

const target = { ...DEFAULT_SETTINGS, bucket: 'b-125', region: 'ap-beijing' };
const origin = 'https://b-125.cos.ap-beijing.myqcloud.com';
describe('FR-10 strict origin', () => {
	it.each(['', origin, `${origin}/`, origin.toUpperCase(), origin.replace('https:', 'http:')])('接受 %s', (value) => {
		expect(validateCustomDomain(value, target).valid).toBe(true);
	});
	it.each(['b-125.cos.ap-beijing.myqcloud.com', `${origin}//`, `${origin}/path`, `${origin}/a/..`, `${origin}?`, `${origin}#`,
		`${origin}:8080`, 'https://user:pass@b-125.cos.ap-beijing.myqcloud.com', 'ftp://example.com', 'https://example.com\\path',
		'https://cos.ap-beijing.myqcloud.com', 'https://cos.ap-beijing.myqcloud.com/b-125'])('拒绝 %s，CDN 授权也不能绕过结构约束', (value) => {
			expect(validateCustomDomain(value, target).valid).toBe(false);
			expect(validateCustomDomain(value, { ...target, allowCustomCdnDomain: true }).valid).toBe(false);
		});
	it('CDN 默认拒绝，明确授权后按完整 origin/端口匹配；错误配置回落', () => {
		const cdn = { ...target, customDomain: 'https://cdn.example.com:8443', allowCustomCdnDomain: true };
		expect(validateCustomDomain(cdn.customDomain, target).valid).toBe(false);
		expect(validateCustomDomain(cdn.customDomain, cdn).valid).toBe(true);
		expect(parseConfiguredCosUrl('https://cdn.example.com:8443/a.png', cdn)?.key).toBe('a.png');
		expect(parseConfiguredCosUrl('https://cdn.example.com/a.png', cdn)).toBeNull();
		const warn = vi.fn();
		expect(resolveObjectOrigin({ ...target, customDomain: 'https://cos.ap-beijing.myqcloud.com' }, warn)).toBe(origin);
		expect(warn).toHaveBeenCalledOnce();
	});
	it('编码只解一次，旧前缀合法对象可读，畸形/外域/原始穿越拒绝', () => {
		const key = 'old/中文 空格(1)%20[#].png';
		const url = buildPublicUrl(target, key);
		expect(url).toContain('中文%20空格%281%29%2520%5B%23%5D.png');
		expect(parseConfiguredCosUrl(url, { ...target })?.key).toBe(key);
		for (const path of ['a/../b', 'a/%2e%2e/b', 'a/..%2Fb', 'a%5Cb', '%ZZ', '', 'a//b']) {
			expect(parseConfiguredCosUrl(`${origin}/${path}`, target)).toBeNull();
		}
		expect(parseConfiguredCosUrl('https://evil.com/a.png', target)).toBeNull();
	});
});
