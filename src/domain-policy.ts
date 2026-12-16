import type { TencentCosSettings } from './types';
import { encodeKeyForMarkdown } from './naming';
import { hasControlCharacters } from './utils';

export type DomainTarget = Pick<TencentCosSettings, 'bucket' | 'region' | 'customDomain' | 'allowCustomCdnDomain'>;
export type DomainValidation = { valid: true; origin: string | null } | { valid: false; reason: string };
export function defaultObjectOrigin(target: DomainTarget): string {
	if (!/^[a-z0-9][a-z0-9-]*$/i.test(target.bucket) || !/^[a-z0-9][a-z0-9-]*$/i.test(target.region)) {
		throw new Error('请配置合法的存储桶和地域信息');
	}
	return `https://${target.bucket}.cos.${target.region}.myqcloud.com`;
}

export function validateCustomDomain(value: string, target: DomainTarget): DomainValidation {
	const domain = value.trim();
	if (!domain) return { valid: true, origin: null };
	const reject = (reason: string): DomainValidation => ({ valid: false, reason: `${reason}；示例：https://<bucket>.cos.<region>.myqcloud.com` });
	if (!/^https?:\/\//i.test(domain) || /[\\\s]/.test(domain) || hasControlCharacters(domain)) return reject('域名必须是完整 http/https origin');
	try {
		const url = new URL(domain);
		// 先检查原字符串，禁止 URL 自动折叠路径或吞掉空 query/hash。
		const suffix = domain.replace(/^https?:\/\/[^/?#]+/i, '');
		if ((suffix !== '' && suffix !== '/') || url.username || url.password || /@/.test(domain)) return reject('域名不能含路径、query、hash 或账号信息');
		if (/^cos\.[^.]+\.myqcloud\.com$/i.test(url.hostname)) return reject('不能使用 COS 服务端点，请使用桶域名');
		const expected = new URL(defaultObjectOrigin(target));
		if (url.hostname.toLowerCase() === expected.hostname.toLowerCase()) {
			if (url.port) return reject('COS 桶域名只能使用默认端口');
		} else if (!target.allowCustomCdnDomain) return reject('请先明确授权自定义 CDN 域名');
		return { valid: true, origin: url.origin };
	} catch { return reject('域名格式无效'); }
}

export function resolveObjectOrigin(target: DomainTarget, warn: (message: string) => void = () => undefined): string {
	const result = validateCustomDomain(target.customDomain, target);
	if (result.valid) return result.origin ?? defaultObjectOrigin(target);
	warn(`自定义域名无效，已使用默认桶域名：${result.reason}`);
	return defaultObjectOrigin(target);
}

export function buildPublicUrl(target: DomainTarget, key: string, warn?: (message: string) => void): string {
	return `${resolveObjectOrigin(target, warn)}/${encodeKeyForMarkdown(key)}`;
}

export function parseConfiguredCosUrl(value: string, target: DomainTarget): { key: string; origin: string } | null {
	try {
		if (!/^https?:\/\//i.test(value) || /[\\\s]/.test(value) || hasControlCharacters(value)) return null;
		const rawPath = /^https?:\/\/[^/?#]+([^?#]*)/i.exec(value)?.[1] ?? '';
		if (/%(?:2f|5c)/i.test(rawPath)) return null;
		const key = decodeURIComponent(rawPath).replace(/^\//, '');
		if (!key || /\\/.test(key) || hasControlCharacters(key) || key.split('/').some((part) => part === '.' || part === '..' || !part)) return null;
		const url = new URL(value);
		if (url.username || url.password || /^https?:\/\/[^/]*@/i.test(value)) return null;
		const bucket = new URL(defaultObjectOrigin(target));
		const custom = validateCustomDomain(target.customDomain, target);
		const isBucket = url.hostname === bucket.hostname && !url.port;
		if (!isBucket && !(custom.valid && custom.origin === url.origin)) return null;
		return { key, origin: url.origin };
	} catch { return null; }
}
