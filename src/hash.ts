import SparkMD5 from 'spark-md5';
import { fromBase64, toBase64 } from './secret-crypto';

export interface CancelCheck { throwIfCancelled(): void }
const HASH_CHUNK_SIZE = 2 * 1024 * 1024;

export async function md5ArrayBuffer(bytes: ArrayBuffer, cancel?: CancelCheck): Promise<string> {
	const hash = new SparkMD5.ArrayBuffer();
	try {
		cancel?.throwIfCancelled();
		for (let offset = 0; offset < bytes.byteLength; offset += HASH_CHUNK_SIZE) {
			cancel?.throwIfCancelled();
			hash.append(bytes.slice(offset, offset + HASH_CHUNK_SIZE));
			if (offset + HASH_CHUNK_SIZE < bytes.byteLength) await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
		}
		cancel?.throwIfCancelled();
		return hash.end().toLowerCase();
	} finally { hash.destroy(); }
}

export async function md5Blob(blob: Blob, cancel?: CancelCheck): Promise<string> {
	const hash = new SparkMD5.ArrayBuffer();
	try {
		cancel?.throwIfCancelled();
		for (let offset = 0; offset < blob.size; offset += HASH_CHUNK_SIZE) {
			cancel?.throwIfCancelled();
			hash.append(await blob.slice(offset, offset + HASH_CHUNK_SIZE).arrayBuffer());
			await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
		}
		cancel?.throwIfCancelled();
		return hash.end().toLowerCase();
	} finally { hash.destroy(); }
}

/** 弱/分片 ETag 不构成 MD5 证明。 */
export function normalizeETag(value?: string): string | null {
	if (!value || /^W\//i.test(value.trim())) return null;
	const normalized = value.trim().replace(/^"([^"]+)"$/, '$1');
	return /^[a-f0-9]{32}$/i.test(normalized) ? normalized.toLowerCase() : null;
}

export function md5HexToBase64(hex: string): string {
	if (!/^[a-f0-9]{32}$/i.test(hex)) throw new Error('MD5 格式无效');
	return toBase64(Uint8Array.from(hex.match(/../g)!, (part) => parseInt(part, 16)));
}
export function md5Base64ToHex(value: string): string {
	const bytes = fromBase64(value);
	if (bytes.length !== 16) throw new Error('Content-MD5 格式无效');
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
