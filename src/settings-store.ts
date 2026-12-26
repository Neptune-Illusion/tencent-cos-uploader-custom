import { DEFAULT_SETTINGS, type TencentCosSettings } from './types';
import { isEncryptedSecret } from './secret-crypto';

const ENUMS = {
	deleteMode: ['trash', 'permanent'], backupFailurePolicy: ['warn', 'abort'],
	watermarkPosition: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
} as const;
const RANGES: Partial<Record<keyof TencentCosSettings, readonly [number, number, boolean]>> = {
	batchConcurrency: [1, 8, true], imageQuality: [1, 100, true],
	maxImageWidth: [0, Number.MAX_SAFE_INTEGER, true], maxImageHeight: [0, Number.MAX_SAFE_INTEGER, true],
	watermarkOpacity: [0, 1, false], expiration: [1, Number.MAX_SAFE_INTEGER, true],
	recycleDelaySeconds: [0, 86400, true],
};

/** 仅接纳已知字段和原类型；加载迁移不写盘。 */
export function normalizeSettings(raw: unknown, warn: (message: string) => void = () => undefined): TencentCosSettings {
	const result = { ...DEFAULT_SETTINGS };
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
	const input = raw as Record<string, unknown>;
	for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof TencentCosSettings>) {
		if (key === 'secretKeyEncrypted' || key === 'backupSecretKeyEncrypted') {
			result[key] = isEncryptedSecret(input[key]) ? { ...input[key] } : null;
			continue;
		}
		if (key === 'settingsVersion') continue;
		const value = input[key];
		if (typeof value !== typeof DEFAULT_SETTINGS[key]) continue;
		if (typeof value === 'number' && !Number.isFinite(value)) continue;
		const options = ENUMS[key as keyof typeof ENUMS] as readonly unknown[] | undefined;
		if (options && !options.includes(value)) continue;
		let normalized = value;
		const range = RANGES[key];
		if (range && typeof value === 'number') {
			normalized = Math.max(range[0], Math.min(range[1], range[2] ? Math.trunc(value) : value));
			if (normalized !== value) warn(`设置 ${key} 已修正到有效范围`);
		}
		Object.assign(result, { [key]: normalized });
	}
	return result;
}

export function needsSecretRecovery(settings: TencentCosSettings): boolean {
	return settings.encryptSecretKey && (!isEncryptedSecret(settings.secretKeyEncrypted) || Boolean(settings.secretKey) ||
		Boolean(settings.backupSecretKey) ||
		Boolean(settings.backupSecretId && !isEncryptedSecret(settings.backupSecretKeyEncrypted)));
}

export function serializeSettings(settings: TencentCosSettings): TencentCosSettings {
	if (settings.encryptSecretKey && (settings.secretKey !== '' || settings.backupSecretKey !== '' || needsSecretRecovery(settings))) {
		throw new Error('加密设置不完整或包含明文，已阻止保存；请恢复密钥配置');
	}
	return structuredClone(settings);
}

/** 保存整个变更事务，不仅排队磁盘 I/O；密码变更和普通设置不会互相覆盖。 */
export class SettingsStore {
	private queue: Promise<unknown> = Promise.resolve();
	private current: TencentCosSettings;
	private fingerprint(): string {
		return JSON.stringify([this.current.encryptSecretKey, this.current.secretKeyEncrypted, this.current.backupSecretKeyEncrypted]);
	}
	readonly recoveryRequired: boolean;
	constructor(settings: TencentCosSettings, private readonly write: (settings: TencentCosSettings) => Promise<void>) {
		this.current = structuredClone(settings);
		this.recoveryRequired = needsSecretRecovery(settings);
	}
	get value(): TencentCosSettings { return structuredClone(this.current); }
	save(settings: TencentCosSettings): Promise<TencentCosSettings> {
		const snapshot = structuredClone(settings);
		const fingerprint = this.fingerprint();
		return this.transact(() => {
			if (fingerprint !== this.fingerprint()) throw new Error('设置已更新，请重试保存');
			return snapshot;
		});
	}
	transact(update: (current: TencentCosSettings) => TencentCosSettings | Promise<TencentCosSettings>): Promise<TencentCosSettings> {
		const pending = this.queue.then(async () => {
			if (this.recoveryRequired) throw new Error('密文配置损坏，已阻止自动保存；请恢复原数据');
			const candidate = serializeSettings(await update(this.value));
			await this.write(candidate);
			this.current = structuredClone(candidate);
			return this.value;
		});
		this.queue = pending.catch(() => undefined);
		return pending;
	}
}
