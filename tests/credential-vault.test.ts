import { describe, expect, it, vi } from 'vitest';
import { CredentialVault } from '../src/credential-vault';
import { decryptSecret, encryptSecret, isEncryptedSecret, MAX_PBKDF2_ITERATIONS, PBKDF2_ITERATIONS } from '../src/secret-crypto';
import { SettingsStore } from '../src/settings-store';
import { DEFAULT_SETTINGS } from '../src/types';

describe('WebCrypto secret envelope', () => {
	it('主备往返，随机 salt/iv，错误密码和角色互换认证失败', async () => {
		const first = await encryptSecret('sensitive', 'pass', 'primary');
		const second = await encryptSecret('sensitive', 'pass', 'primary');
		expect(first.iterations).toBe(PBKDF2_ITERATIONS);
		expect(first.iv).not.toBe(second.iv);
		expect(first.salt).not.toBe(second.salt);
		await expect(decryptSecret(first, 'pass', 'primary')).resolves.toBe('sensitive');
		await expect(decryptSecret(first, 'wrong', 'primary')).rejects.toThrow('解锁失败');
		await expect(decryptSecret(first, 'pass', 'backup')).rejects.toThrow('解锁失败');
		for (const iterations of [0, 209999, MAX_PBKDF2_ITERATIONS + 1, Infinity, 210000.5]) {
			expect(isEncryptedSecret({ ...first, iterations })).toBe(false);
		}
		expect(isEncryptedSecret({ ...first, iv: 'broken' })).toBe(false);
		expect(isEncryptedSecret({ ...first, salt: '' })).toBe(false);
	});
	it('缺少 WebCrypto 时明确拒绝，不降级加密', async () => {
		vi.stubGlobal('crypto', undefined);
		try { await expect(encryptSecret('key', 'pass', 'primary')).rejects.toThrow('WebCrypto'); }
		finally { vi.unstubAllGlobals(); }
	});
});

describe('CredentialVault', () => {
	function setup() {
		const write = vi.fn().mockResolvedValue(undefined);
		const store = new SettingsStore({
			...DEFAULT_SETTINGS, secretId: 'main-id', secretKey: 'main-key',
			backupSecretId: 'backup-id', backupSecretKey: 'backup-key'
		}, write);
		return { write, store, vault: new CredentialVault(store) };
	}
	it('主备一起加密，启动锁定；并发只询问一次，锁定清除会话引用', async () => {
		const { store, vault, write } = setup();
		await vault.setMasterPassword('pass', 'pass');
		expect(store.value).toMatchObject({ secretKey: '', backupSecretKey: '', encryptSecretKey: true });
		expect(JSON.stringify(write.mock.calls)).not.toContain('main-key');
		expect(JSON.stringify(write.mock.calls)).not.toContain('backup-key');
		expect(vault.state).toBe('locked');
		expect(() => vault.getCredentials()).toThrow('解锁');
		let answer!: (value: string) => void;
		const prompt = vi.fn(() => new Promise<string>((resolve) => { answer = resolve; }));
		const first = vault.ensureUnlocked(prompt), second = vault.ensureUnlocked(prompt);
		answer('pass');
		expect(await Promise.all([first, second])).toEqual([true, true]);
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(vault.getCredentials()).toEqual({ secretId: 'main-id', secretKey: 'main-key' });
		expect(vault.getCredentials('backup')).toEqual({ secretId: 'backup-id', secretKey: 'backup-key' });
		vault.lock();
		expect(() => vault.getCredentials()).toThrow('解锁');
		const restarted = new CredentialVault(store);
		expect(restarted.state).toBe('locked');
	});
	it('取消/错误密码保持锁定；取消期间 lock 防止迟到解锁', async () => {
		const { vault } = setup();
		await vault.setMasterPassword('pass', 'pass');
		await expect(vault.ensureUnlocked(async () => null)).resolves.toBe(false);
		await expect(vault.ensureUnlocked(async () => 'wrong')).rejects.toThrow('解锁失败');
		expect(vault.state).toBe('locked');
		const pending = vault.ensureUnlocked(async () => { vault.lock(); return 'pass'; });
		await expect(pending).resolves.toBe(false);
		expect(() => vault.getCredentials()).toThrow();
	});
	it('设置/修改/清除验证密码；失败保存保留旧密文和状态', async () => {
		const { store, vault, write } = setup();
		await expect(vault.setMasterPassword('pass', 'other')).rejects.toThrow('一致');
		await vault.setMasterPassword('pass', 'pass');
		const original = store.value;
		await expect(vault.changeMasterPassword('wrong', 'new', 'new')).rejects.toThrow('解锁失败');
		write.mockRejectedValueOnce(new Error('disk'));
		await expect(vault.changeMasterPassword('pass', 'new', 'new')).rejects.toThrow('disk');
		expect(store.value).toEqual(original);
		await vault.changeMasterPassword('pass', 'new', 'new');
		expect(store.value.secretKeyEncrypted?.iv).not.toBe(original.secretKeyEncrypted?.iv);
		await expect(vault.clearMasterPassword('pass')).rejects.toThrow();
		await vault.clearMasterPassword('new');
		expect(store.value).toMatchObject({ encryptSecretKey: false, secretKey: 'main-key', backupSecretKey: 'backup-key', secretKeyEncrypted: null, backupSecretKeyEncrypted: null });
	});
	it('加密更新密钥重新认证，主备仍无明文；空备份账号复用主账号', async () => {
		const { store, vault } = setup();
		await vault.setMasterPassword('pass', 'pass');
		await expect(vault.updateSecret('primary', 'new-key', 'wrong')).rejects.toThrow();
		await vault.updateSecret('primary', 'new-key', 'pass');
		expect(store.value.secretKey).toBe('');
		await vault.ensureUnlocked(async () => 'pass');
		expect(vault.getCredentials().secretKey).toBe('new-key');
		const plain = new CredentialVault(new SettingsStore({ ...DEFAULT_SETTINGS, secretId: 'id', secretKey: 'key' }, async () => undefined));
		expect(plain.getCredentials('backup')).toEqual(plain.getCredentials());
	});
});
