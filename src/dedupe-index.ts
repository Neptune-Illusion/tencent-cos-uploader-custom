import { CosClient, parseObjectsPage, type ListedObject, type ObjectResponse } from './cos-client';
import { md5ArrayBuffer, normalizeETag } from './hash';
import { hasControlCharacters } from './utils';
import { sanitizeObjectPath } from './naming';
import { MAX_VERIFY_READBACK_BYTES, ObjectVerifier, contentLength } from './object-verifier';
import type { ObjectRef, VerificationState } from './types';

export const INDEX_TTL_MS = 24 * 60 * 60 * 1000;
export interface IndexStorage {
	exists: (path: string) => Promise<boolean>;
	read: (path: string) => Promise<string>;
	write: (path: string, data: string) => Promise<unknown>;
	rename: (from: string, to: string) => Promise<unknown>;
	/** Obsidian adapter.rename 在目标已存在时会抛错；提供 remove 时可先删除旧索引再替换。 */
	remove?: (path: string) => Promise<unknown>;
}
export interface DedupeScope { bucket: string; region: string; prefix: string }
interface Entry extends ListedObject {
	md5: string; verifiedAt?: number;
	evidence: 'verified-upload' | 'verified-readback' | 'list-etag' | 'put-only';
}
interface ScopeData extends DedupeScope {
	entries: Record<string, Entry[]>;
	unhashedCandidates: ListedObject[];
	scan: { complete: boolean; marker?: string; startedAt?: number; completedAt?: number };
}
interface IndexData { version: 1; scopes: Record<string, ScopeData> }
export interface IndexedTransfer { object: ObjectRef; source: 'uploaded' | 'deduped'; verification: VerificationState }
export function normalizeScope(scope: DedupeScope): DedupeScope { return { bucket: scope.bucket, region: scope.region, prefix: sanitizeObjectPath(scope.prefix) }; }
export function scopeId(scope: DedupeScope): string { const s = normalizeScope(scope); return JSON.stringify([s.bucket, s.region, s.prefix]); }
function inScope(key: string, scope: DedupeScope): boolean {
	return Boolean(key) && !key.endsWith('/') && !key.includes('\\') && !hasControlCharacters(key) &&
		!key.split('/').some((part) => !part || part === '.' || part === '..') &&
		new TextEncoder().encode(key).byteLength <= 1024 && (!scope.prefix || key.startsWith(`${scope.prefix}/`));
}
function cancelled(signal?: AbortSignal): void { if (signal?.aborted) throw new Error('去重索引操作已取消'); }

/** 缓存只提供候选；每次复用必须重新在线验证。插件各上传器共享同一个实例。 */
export class DedupeIndex {
	private data: IndexData = { version: 1, scopes: {} };
	private loading?: Promise<void>;
	private writes: Promise<void> = Promise.resolve();
	private readonly flights = new Map<string, Promise<unknown>>();
	private readonly scans = new Map<string, Promise<void>>();
	private readonly restricted = new Set<string>();
	private readonly unknownBySize = new WeakMap<ScopeData, Map<number, Set<ListedObject>>>();
	constructor(private readonly storage?: IndexStorage, private readonly path = 'cos-index.v1.json',
		private readonly warn: (message: string) => void = () => undefined, private readonly now = Date.now) { }
	load(): Promise<void> {
		return this.loading ??= (async () => {
			if (!this.storage) return;
			try {
				if (!await this.storage.exists(this.path)) return;
				const raw = JSON.parse(await this.storage.read(this.path)) as IndexData;
				if (raw.version !== 1 || !raw.scopes || typeof raw.scopes !== 'object') throw new Error('版本无效');
				// 白名单重建，不让任意缓存字段、域名或越界 key 进入运行时。
				for (const value of Object.values(raw.scopes)) {
					if (!value || typeof value.bucket !== 'string' || typeof value.region !== 'string' || typeof value.prefix !== 'string') continue;
					const scope = normalizeScope(value), target = this.scope(scope);
					const accept = (item: ListedObject) => item && typeof item.key === 'string' && inScope(item.key, scope) && Number.isSafeInteger(item.size) && item.size >= 0;
					for (const items of Object.values(value.entries ?? {})) {
						if (!Array.isArray(items)) continue;
						for (const entry of items) if (accept(entry) && /^[a-f0-9]{32}$/.test(entry.md5)) this.add(target, {
							key: entry.key, size: entry.size, md5: entry.md5,
							...(typeof entry.etag === 'string' ? { etag: entry.etag } : {}),
							evidence: ['verified-upload', 'verified-readback', 'list-etag', 'put-only'].includes(entry.evidence) ? entry.evidence : 'put-only'
						});
					}
					for (const item of value.unhashedCandidates ?? []) if (accept(item)) this.addUnknown(target, { key: item.key, size: item.size, ...(typeof item.etag === 'string' ? { etag: item.etag } : {}) });
					if (value.scan && typeof value.scan.complete === 'boolean') target.scan = {
						complete: value.scan.complete,
						...(typeof value.scan.marker === 'string' ? { marker: value.scan.marker } : {}),
						...(Number.isFinite(value.scan.completedAt) ? { completedAt: value.scan.completedAt } : {})
					};
				}
			} catch { this.data = { version: 1, scopes: {} }; this.warn('去重索引损坏或版本不支持，将重新发现对象'); }
		})();
	}
	private scope(input: DedupeScope): ScopeData {
		const scope = normalizeScope(input), id = scopeId(scope);
		return this.data.scopes[id] ??= { ...scope, entries: {}, unhashedCandidates: [], scan: { complete: false } };
	}
	private remove(scope: ScopeData, key: string): void {
		for (const hash of Object.keys(scope.entries)) {
			scope.entries[hash] = scope.entries[hash].filter((item) => item.key !== key);
			if (!scope.entries[hash].length) delete scope.entries[hash];
		}
		for (const item of scope.unhashedCandidates) if (item.key === key) this.unknownBySize.get(scope)?.get(item.size)?.delete(item);
		scope.unhashedCandidates = scope.unhashedCandidates.filter((item) => item.key !== key);
	}
	private add(scope: ScopeData, entry: Entry): void {
		this.remove(scope, entry.key);
		(scope.entries[entry.md5] ??= []).push(entry);
	}
	private addUnknown(scope: ScopeData, entry: ListedObject): void {
		this.remove(scope, entry.key); scope.unhashedCandidates.push(entry);
		let sizes = this.unknownBySize.get(scope);
		if (!sizes) { sizes = new Map(); this.unknownBySize.set(scope, sizes); }
		let items = sizes.get(entry.size);
		if (!items) { items = new Set(); sizes.set(entry.size, items); }
		items.add(entry);
	}
	flush(): Promise<void> {
		this.writes = this.writes.then(async () => {
			if (!this.storage) return;
			try {
				await this.storage.write(`${this.path}.tmp`, JSON.stringify(this.data));
				try { await this.storage.rename(`${this.path}.tmp`, this.path); }
				catch (renameError) {
					// Obsidian 的 adapter.rename 不允许覆盖已存在文件（"Destination file already exists!"）。
					// 索引文件已存在时先删除旧文件再原子替换，避免每次 flush 都失败导致提示“跨会话缓存未保存”。
					if (!this.storage.remove || !await this.storage.exists(this.path)) throw renameError;
					await this.storage.remove(this.path);
					await this.storage.rename(`${this.path}.tmp`, this.path);
				}
			} catch { this.warn('跨会话缓存未保存，当前会话仍可去重'); }
		});
		return this.writes;
	}
	async invalidate(input?: DedupeScope): Promise<void> {
		await this.load();
		const scopes = input ? [this.scope(input)] : Object.values(this.data.scopes);
		for (const scope of scopes) { scope.scan = { complete: false }; this.restricted.delete(scopeId(scope)); }
		await this.flush();
	}
	async ensureScopeIndexed(input: DedupeScope, client: CosClient, signal?: AbortSignal): Promise<void> {
		await this.load(); cancelled(signal);
		const scope = this.scope(input), id = scopeId(scope);
		if (this.restricted.has(id) || (scope.scan.complete && scope.scan.completedAt !== undefined && this.now() - scope.scan.completedAt < INDEX_TTL_MS)) return;
		const running = this.scans.get(id);
		if (running) { await running; cancelled(signal); return; }
		const scan = this.scan(scope, client, signal);
		this.scans.set(id, scan);
		try { await scan; } finally { this.scans.delete(id); }
	}
	private async scan(scope: ScopeData, client: CosClient, signal?: AbortSignal): Promise<void> {
		if (scope.scan.complete) scope.scan = { complete: false };
		scope.scan.startedAt = this.now();
		const seen = new Set<string>();
		try {
			for (;;) {
				cancelled(signal);
				const marker = scope.scan.marker ?? '';
				seen.add(marker);
				const response = await client.listObjectsPage(scope.prefix ? `${scope.prefix}/` : '', marker, 500);
				if (response.status === 403) {
					this.restricted.add(scopeId(scope));
					this.warn('缺少 ListBucket/ListObjects 权限，去重仅覆盖已知索引');
					return;
				}
				if (response.status !== 200) throw new Error(`列举失败 [HTTP ${response.status}]`);
				const page = parseObjectsPage(response.bytes);
				for (const item of page.objects) {
					if (!inScope(item.key, scope)) continue;
					const md5 = normalizeETag(item.etag);
					if (md5) this.add(scope, { ...item, md5, evidence: 'list-etag' }); else this.addUnknown(scope, item);
				}
				if (!page.truncated) {
					cancelled(signal);
					scope.scan = { ...scope.scan, complete: true, completedAt: this.now(), marker: undefined };
					await this.flush(); return;
				}
				const next = page.nextMarker ?? page.objects[page.objects.length - 1]?.key;
				if (!next || seen.has(next)) throw new Error('列举 marker 重复或无进展');
				scope.scan.marker = next;
				await this.flush();
				cancelled(signal);
			}
		} catch (error) {
			await this.flush();
			if (signal?.aborted) throw error;
			this.warn('去重索引扫描未完成，已保存进度；本次仅覆盖已知索引');
		}
	}
	private async discoverUnknown(scope: ScopeData, expected: { md5: string; size: number }, client: CosClient, signal?: AbortSignal): Promise<IndexedTransfer | undefined> {
		for (const item of [...(this.unknownBySize.get(scope)?.get(expected.size) ?? [])]) {
			cancelled(signal);
			try {
				const head = await client.headObject(item.key);
				if (head.status === 403 || head.status === 401) throw new Error(`对象读取权限不足 [HTTP ${head.status}]`);
				if (head.status === 404) { this.remove(scope, item.key); continue; }
				if (![200, 405, 501].includes(head.status)) continue;
				if (head.status === 200 && contentLength(head.headers) !== null && contentLength(head.headers) !== item.size) { this.remove(scope, item.key); continue; }
				let readback: ObjectResponse | undefined;
				let md5 = head.status === 200 ? normalizeETag(head.headers.etag) : null;
				const metadata = head.headers['x-cos-meta-content-md5'];
				if (head.status === 200 && !md5 && metadata && /^[a-f0-9]{32}$/i.test(metadata)) md5 = metadata.toLowerCase();
				if (!md5 && item.size <= MAX_VERIFY_READBACK_BYTES) {
					const response = await client.getObject(item.key, item.size);
					readback = response;
					if (response.status === 403 || response.status === 401) throw new Error(`对象读取权限不足 [HTTP ${response.status}]`);
					if (response.status !== 200 || response.bytes.byteLength !== item.size || (contentLength(response.headers) !== null && contentLength(response.headers) !== item.size)) continue;
					md5 = await md5ArrayBuffer(response.bytes, { throwIfCancelled: () => { if (signal?.aborted) throw new Error('操作已取消'); } });
				}
				if (md5) {
					this.add(scope, { ...item, md5, evidence: readback ? 'verified-readback' : 'list-etag' });
					if (md5 === expected.md5) {
						// 本轮已有的完整响应直接交给同一校验器，避免分片候选被完整下载两次。
						await new ObjectVerifier({ headObject: async () => head, getObject: async (key, maximum) => readback ?? client.getObject(key, maximum) }).verifyUploadedObject(item.key, expected);
						return this.reused(scope, item.key);
					}
				}
			} catch (error) { if (signal?.aborted || /HTTP (401|403)/.test(String(error))) throw error; }
		}
		await this.flush();
		return undefined;
	}
	private reused(scope: ScopeData, key: string): IndexedTransfer {
		return { object: { bucket: scope.bucket, region: scope.region, prefix: scope.prefix, key, relativeKey: scope.prefix ? key.slice(scope.prefix.length + 1) : key }, source: 'deduped', verification: 'verified' };
	}
	async findOrUpload(input: DedupeScope, expected: { md5: string; size: number }, client: CosClient,
		upload: () => Promise<IndexedTransfer>, signal?: AbortSignal): Promise<IndexedTransfer> {
		await this.load(); cancelled(signal);
		const scope = this.scope(input), lock = JSON.stringify([scopeId(scope), expected.md5, expected.size]);
		const previous = this.flights.get(lock);
		const run = (async () => {
			if (previous) await previous.catch(() => undefined);
			cancelled(signal);
			const find = async (): Promise<IndexedTransfer | undefined> => {
				for (const entry of [...(scope.entries[expected.md5] ?? [])].filter((item) => item.size === expected.size)) {
					cancelled(signal);
					try {
						await new ObjectVerifier(client).verifyUploadedObject(entry.key, expected);
						entry.verifiedAt = this.now();
						return this.reused(scope, entry.key);
					} catch (error) {
						if (/HTTP (401|403)/.test(String(error))) throw error;
						this.remove(scope, entry.key);
					}
				}
				return undefined;
			};
			let found = await find();
			if (!found) {
				await this.ensureScopeIndexed(scope, client, signal);
				found = await find();
				if (!found) found = await this.discoverUnknown(scope, expected, client, signal);
			}
			if (found) { await this.flush(); return found; }
			cancelled(signal);
			const result = await upload();
			this.add(scope, { key: result.object.key, size: expected.size, md5: expected.md5,
				evidence: result.verification === 'verified' ? 'verified-upload' : 'put-only', ...(result.verification === 'verified' ? { verifiedAt: this.now() } : {}) });
			await this.flush();
			return result;
		})();
		this.flights.set(lock, run);
		try { return await run; } finally { if (this.flights.get(lock) === run) this.flights.delete(lock); }
	}
}
