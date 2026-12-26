import { extractAttachmentLinks } from './attachment-links';
import { parseConfiguredCosUrl } from './domain-policy';
import type { TencentCosSettings } from './types';

export type NativeCleanupSettings = Pick<TencentCosSettings, 'bucket' | 'region' | 'prefix' | 'customDomain' | 'allowCustomCdnDomain' | 'publicRead' | 'expiration'>;

export interface RemoteDeletionAdapter {
	listNotes(): string[];
	readNote(path: string): Promise<string>;
	getEditorTexts(): string[];
	getRevision(): number;
	getGeneration(): number;
	getFingerprint(): string;
	getSettings(): NativeCleanupSettings;
	getCandidates(): Promise<string[]>;
	archiveObject(key: string, guard: () => void): Promise<void>;
	checkProtection: () => Promise<boolean>;
	isImageKey?: (key: string) => boolean;
}

export interface RemoteDeletionReview {
	complete: boolean;
	safe: string[];
	shared: string[];
	references: Map<string, string[]>;
	revision: number;
	generation: number;
	fingerprint: string;
	reason?: 'scan-failed' | 'vault-changed' | 'config-changed';
}

export interface RemoteDeletionScanOptions { readNote?: (path: string) => Promise<string>; afterRead?: () => void }

/** Vault-local scan and race-guarded COS archive coordinator. */
export class RemoteDeletionCoordinator {
	private readonly locks = new Set<string>();
	private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; cancel: () => void }>();
	private readonly generation = new Map<string, number>();
	private pendingEpoch = 0;
	constructor(private readonly adapter: RemoteDeletionAdapter, private readonly options: { gracePeriodMs?: number } = {}) { }
	async checkProtection(): Promise<boolean> {
		try { return this.adapter.checkProtection ? await this.adapter.checkProtection() : false; } catch { return false; }
	}
	cancelPending(): void {
		this.pendingEpoch++;
		for (const key of [...this.pending.keys()]) this.cancel(key);
	}

	private empty(complete: boolean, revision: number, generation: number, fingerprint: string, reason?: RemoteDeletionReview['reason']): RemoteDeletionReview {
		return { complete, safe: [], shared: [], references: new Map(), revision, generation, fingerprint, reason };
	}
	async scanOrphans(): Promise<RemoteDeletionReview> {
		const revision = this.adapter.getRevision(), generation = this.adapter.getGeneration(), fingerprint = this.adapter.getFingerprint();
		try {
			const candidates = await this.adapter.getCandidates();
			const scan = await this.review(candidates);
			return revision === this.adapter.getRevision() && generation === this.adapter.getGeneration() && fingerprint === this.adapter.getFingerprint()
				? scan : this.empty(false, revision, generation, fingerprint, revision !== this.adapter.getRevision() ? 'vault-changed' : 'config-changed');
		} catch { return this.empty(false, revision, generation, fingerprint, 'scan-failed'); }
	}
	async review(keys: string[], overrides: RemoteDeletionScanOptions = {}): Promise<RemoteDeletionReview> {
		const revision = this.adapter.getRevision(), generation = this.adapter.getGeneration(), fingerprint = this.adapter.getFingerprint();
		const notes = [...this.adapter.listNotes()].sort();
		const references = new Map<string, string[]>();
		const textSources: Array<{ path: string; text: string }> = [];
		try {
			for (const path of notes) { textSources.push({ path, text: await (overrides.readNote ?? (value => this.adapter.readNote(value)))(path) }); overrides.afterRead?.(); }
			for (const [index, text] of this.adapter.getEditorTexts().entries()) textSources.push({ path: `editor:${index}`, text });
			const settings = this.adapter.getSettings();
			for (const { path, text } of textSources) {
				const links = extractAttachmentLinks(text);
				if (!/\[[^\]]*\]\s*\[[^\]]*\]/.test(text) && !/\[[^\]]+\]:/.test(text)) { /* supported links fully parsed */ }
				else if (!links.length) throw new Error('unparsed-reference');
				for (const link of links) {
					if (!link.isExternal) continue;
					const parsed = parseConfiguredCosUrl(link.path, settings);
					if (!parsed) continue;
					const locations = references.get(parsed.key) ?? [];
					if (!locations.includes(path)) locations.push(path);
					references.set(parsed.key, locations);
				}
				for (const match of text.matchAll(/https?:\/\/[^\s<>"')\]}]+/gi)) {
					const parsed = parseConfiguredCosUrl(match[0].replace(/[.,;]+$/, ''), settings);
					if (!parsed) continue;
					const locations = references.get(parsed.key) ?? [];
					if (!locations.includes(path)) locations.push(path);
					references.set(parsed.key, locations);
				}
			}
		} catch { return this.empty(false, revision, generation, fingerprint, 'scan-failed'); }
		if (revision !== this.adapter.getRevision()) return this.empty(false, revision, generation, fingerprint, 'vault-changed');
		if (generation !== this.adapter.getGeneration() || fingerprint !== this.adapter.getFingerprint()) return this.empty(false, revision, generation, fingerprint, 'config-changed');
		const settingsPrefix = this.adapter.getSettings().prefix.replace(/^\/+|\/+$/g, '');
		const inScope = (key: string): boolean => Boolean(key) && (!settingsPrefix || key.startsWith(`${settingsPrefix}/`)) &&
			(this.adapter.isImageKey ? this.adapter.isImageKey(key) : /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(key));
		const unique = [...new Set(keys)].filter(inScope);
		return { complete: true, safe: unique.filter(key => !references.has(key)), shared: unique.filter(key => references.has(key)), references,
			revision, generation, fingerprint };
	}
	cancel(key: string): void { const pending = this.pending.get(key); if (pending) { clearTimeout(pending.timer); pending.cancel(); this.pending.delete(key); } }
	async archive(keys: string[], approvedShared: string[] = [], gracePeriodMs = this.options.gracePeriodMs ?? 500): Promise<{ complete: boolean; archived: string[]; shared: string[]; reason?: RemoteDeletionReview['reason'] }> {
		const epoch = this.pendingEpoch;
		if (!await this.checkProtection()) return { complete: false, archived: [], shared: [], reason: 'scan-failed' };
		const result = await this.review(keys);
		if (!result.complete) return { complete: false, archived: [], shared: [], reason: result.reason };
		if (epoch !== this.pendingEpoch) return { complete: false, archived: [], shared: result.shared, reason: 'vault-changed' };
		const prefix = this.adapter.getSettings().prefix.replace(/^\/+|\/+$/g, '');
		const inPrefix = (key: string): boolean => !prefix || key.startsWith(`${prefix}/`);
		const shared = result.shared.filter(key => !approvedShared.includes(key));
		const approved = [...result.safe, ...result.shared.filter(key => approvedShared.includes(key))].filter(inPrefix);
		const archived: string[] = [];
		for (const key of approved) {
			const taskGeneration = (this.generation.get(key) ?? 0) + 1; this.generation.set(key, taskGeneration);
			const outcome = await new Promise<'archived' | 'cancelled' | 'failed'>(resolve => {
				if (epoch !== this.pendingEpoch) { resolve('cancelled'); return; }
				const timer = setTimeout(() => { void (async () => {
					this.pending.delete(key);
					if (taskGeneration !== this.generation.get(key) || result.revision !== this.adapter.getRevision() || result.generation !== this.adapter.getGeneration() || result.fingerprint !== this.adapter.getFingerprint()) { resolve('cancelled'); return; }
					if (this.locks.has(key)) { resolve('cancelled'); return; }
					this.locks.add(key);
					try { await this.adapter.archiveObject(key, () => {
						if (result.revision !== this.adapter.getRevision() || result.generation !== this.adapter.getGeneration() || result.fingerprint !== this.adapter.getFingerprint()) throw new Error('cleanup-stale');
					}); resolve('archived'); } catch { resolve('failed'); } finally { this.locks.delete(key); }
				})(); }, gracePeriodMs);
				this.pending.set(key, { timer, cancel: () => resolve('cancelled') });
			});
			if (outcome === 'archived') archived.push(key);
		}
		return { complete: result.complete, archived, shared };
	}
}

