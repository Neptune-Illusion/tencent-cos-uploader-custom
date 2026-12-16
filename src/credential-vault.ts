import { decryptSecret, encryptSecret } from './secret-crypto';
import { needsSecretRecovery, SettingsStore } from './settings-store';
import type { Credentials, TargetRole, TencentCosSettings } from './types';

export type CredentialState = 'plain' | 'locked' | 'unlocking' | 'unlocked' | 'recoveryRequired';
type Secrets = { primary: string; backup: string };
export class CredentialVault {
	state: CredentialState;
	private secrets: Secrets | null = null;
	private unlocking: Promise<boolean> | null = null;
	private generation = 0;
	constructor(private readonly store: SettingsStore) {
		this.state = needsSecretRecovery(store.value) ? 'recoveryRequired' : store.value.encryptSecretKey ? 'locked' : 'plain';
	}
	lock(): void {
		this.generation++;
		this.secrets = null;
		this.state = needsSecretRecovery(this.store.value) ? 'recoveryRequired' : this.store.value.encryptSecretKey ? 'locked' : 'plain';
	}
	async ensureUnlocked(prompt: () => Promise<string | null>): Promise<boolean> {
		if (this.state === 'plain' || this.state === 'unlocked') return true;
		if (this.state === 'recoveryRequired') throw new Error('密文配置损坏，请恢复原数据');
		if (this.unlocking) return this.unlocking;
		const generation = this.generation;
		this.state = 'unlocking';
		this.unlocking = (async () => {
			try {
				const password = await prompt();
				if (password === null) return false;
				const secrets = await this.decrypt(this.store.value, password);
				if (generation !== this.generation) return false;
				this.secrets = secrets;
				this.state = 'unlocked';
				return true;
			} finally {
				if (this.state === 'unlocking') this.state = 'locked';
				this.unlocking = null;
			}
		})();
		return this.unlocking;
	}
	getCredentials(role: TargetRole = 'primary'): Credentials {
		const settings = this.store.value;
		if (settings.encryptSecretKey && this.state !== 'unlocked') throw new Error('请先解锁 COS 密钥');
		const primary = { secretId: settings.secretId, secretKey: settings.encryptSecretKey ? this.secrets!.primary : settings.secretKey };
		if (role === 'primary') return primary;
		const backupKey = settings.encryptSecretKey ? this.secrets!.backup : settings.backupSecretKey;
		if (!settings.backupSecretId && !backupKey) return primary;
		if (!settings.backupSecretId || !backupKey) throw new Error('备份账号 SecretId 和 SecretKey 必须同时填写');
		return { secretId: settings.backupSecretId, secretKey: backupKey };
	}
	private async decrypt(settings: TencentCosSettings, password: string): Promise<Secrets> {
		if (needsSecretRecovery(settings)) throw new Error('密文配置损坏，请恢复原数据');
		return {
			primary: await decryptSecret(settings.secretKeyEncrypted!, password, 'primary'),
			backup: settings.backupSecretKeyEncrypted ? await decryptSecret(settings.backupSecretKeyEncrypted, password, 'backup') : '',
		};
	}
	private checkPassword(password: string, confirmation: string): void {
		if (!password || password !== confirmation) throw new Error('两次主密码必须一致且不能为空');
	}
	private async encrypted(settings: TencentCosSettings, secrets: Secrets, password: string): Promise<TencentCosSettings> {
		if (!secrets.primary) throw new Error('请先配置主桶 SecretKey');
		if (Boolean(settings.backupSecretId) !== Boolean(secrets.backup)) throw new Error('备份账号 SecretId 和 SecretKey 必须同时填写');
		return {
			...settings, encryptSecretKey: true, secretKey: '', backupSecretKey: '',
			secretKeyEncrypted: await encryptSecret(secrets.primary, password, 'primary'),
			backupSecretKeyEncrypted: secrets.backup ? await encryptSecret(secrets.backup, password, 'backup') : null
		};
	}
	async setMasterPassword(password: string, confirmation: string): Promise<void> {
		this.checkPassword(password, confirmation);
		await this.store.transact(async (current) => {
			if (current.encryptSecretKey) throw new Error('请使用修改主密码操作');
			return this.encrypted(current, { primary: current.secretKey, backup: current.backupSecretKey }, password);
		});
		this.lock();
	}
	async changeMasterPassword(oldPassword: string, password: string, confirmation: string): Promise<void> {
		this.checkPassword(password, confirmation);
		await this.store.transact(async (current) => this.encrypted(current, await this.decrypt(current, oldPassword), password));
		this.lock();
	}
	async clearMasterPassword(password: string): Promise<void> {
		await this.store.transact(async (current) => {
			const secrets = await this.decrypt(current, password);
			return {
				...current, encryptSecretKey: false, secretKey: secrets.primary, backupSecretKey: secrets.backup,
				secretKeyEncrypted: null, backupSecretKeyEncrypted: null
			};
		});
		this.lock();
	}
	async updateSecret(role: TargetRole, value: string, password?: string): Promise<void> {
		await this.store.transact(async (current) => {
			if (!current.encryptSecretKey) return { ...current, [role === 'primary' ? 'secretKey' : 'backupSecretKey']: value };
			if (!password) throw new Error('更新密文需要验证当前主密码');
			const secrets = await this.decrypt(current, password);
			secrets[role] = value;
			return this.encrypted(current, secrets, password);
		});
		this.lock();
	}
	async updateBackupCredentials(secretId: string, secretKey: string, password?: string): Promise<void> {
		if (Boolean(secretId) !== Boolean(secretKey)) throw new Error('备份账号 SecretId 和 SecretKey 必须同时填写');
		await this.store.transact(async current => {
			const candidate = { ...current, backupSecretId: secretId };
			if (!current.encryptSecretKey) return { ...candidate, backupSecretKey: secretKey, backupSecretKeyEncrypted: null };
			if (!password) throw new Error('更新密文需要验证当前主密码');
			const secrets = await this.decrypt(current, password);
			return this.encrypted(candidate, { ...secrets, backup: secretKey }, password);
		});
		this.lock();
	}
}

/** SecretStore 是凭据服务的语义别名，不另存一份明文状态。 */
export { CredentialVault as SecretStore };
