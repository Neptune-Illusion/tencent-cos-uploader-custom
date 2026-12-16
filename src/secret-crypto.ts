import type { EncryptedSecret, TargetRole } from './types';

export const PBKDF2_ITERATIONS = 210000;
export const MAX_PBKDF2_ITERATIONS = 2000000;

export function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
		throw new Error('密文 base64 数据无效');
	}
	const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
	if (toBase64(bytes) !== value) throw new Error('密文 base64 数据无效');
	return bytes;
}

export function isEncryptedSecret(value: unknown): value is EncryptedSecret {
	if (!value || typeof value !== 'object') return false;
	const secret = value as EncryptedSecret;
	try {
		return typeof secret.ciphertext === 'string' && typeof secret.iv === 'string' &&
			typeof secret.salt === 'string' && Number.isInteger(secret.iterations) &&
			secret.iterations >= PBKDF2_ITERATIONS && secret.iterations <= MAX_PBKDF2_ITERATIONS &&
			fromBase64(secret.salt).length === 16 && fromBase64(secret.iv).length === 12 &&
			fromBase64(secret.ciphertext).length >= 16;
	} catch { return false; }
}

function webCrypto(): Crypto {
	if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
		throw new Error('当前环境缺少 WebCrypto，无法加密或解锁密钥');
	}
	return globalThis.crypto;
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
	const crypto = webCrypto();
	const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
	return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material,
		{ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function aad(role: TargetRole): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(`tencent-cos-uploader-custom:settings-v1:${role}`);
}

export async function encryptSecret(secret: string, password: string, role: TargetRole): Promise<EncryptedSecret> {
	if (!password) throw new Error('主密码不能为空');
	const crypto = webCrypto();
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await derive(password, salt, PBKDF2_ITERATIONS);
	const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(role) }, key, new TextEncoder().encode(secret));
	return { ciphertext: toBase64(new Uint8Array(encrypted)), iv: toBase64(iv), salt: toBase64(salt), iterations: PBKDF2_ITERATIONS };
}

export async function decryptSecret(secret: EncryptedSecret, password: string, role: TargetRole): Promise<string> {
	if (!isEncryptedSecret(secret)) throw new Error('密文数据损坏，需要恢复配置');
	const crypto = webCrypto();
	const key = await derive(password, fromBase64(secret.salt), secret.iterations);
	try {
		const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(secret.iv), additionalData: aad(role) }, key, fromBase64(secret.ciphertext));
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch { throw new Error('解锁失败：主密码错误或密文损坏'); }
}
