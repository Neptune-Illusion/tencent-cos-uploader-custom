import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/types';
import { normalizeSettings, serializeSettings, SettingsStore } from '../src/settings-store';
import { encryptSecret } from '../src/secret-crypto';

describe('settings migration', () => {
	it('旧扁平设置保留，新增默认值、删除策略和 CDN 授权不变，迁移不写盘', () => {
		const settings = normalizeSettings({ secretKey: 'legacy', deleteLocalAfterUpload: true, customDomain: 'cdn.example.com' });
		expect(settings).toMatchObject({
			secretKey: 'legacy', customDomain: 'cdn.example.com', settingsVersion: 1,
			deleteLocalAfterUpload: true, deleteMode: 'trash', verifyAfterUpload: true, dedupeByHash: true, allowCustomCdnDomain: false,
			autoRecycleCos: true, recycleOnLinkRemoval: true, recycleOnNoteDelete: true, recycleDelaySeconds: 10,
		});
	});
	it('云端回收等待时间限制为 0–86400 秒整数', () => {
		expect(normalizeSettings({ recycleDelaySeconds: -3 }).recycleDelaySeconds).toBe(0);
		expect(normalizeSettings({ recycleDelaySeconds: 86401.8 }).recycleDelaySeconds).toBe(86400);
		expect(normalizeSettings({ recycleDelaySeconds: 30 }).recycleDelaySeconds).toBe(30);
	});
	it('严格字段类型、有限数、整数、范围和枚举，拒绝任意字段', () => {
		const warn = vi.fn();
		const settings = normalizeSettings({
			publicRead: 'true', batchConcurrency: 99.7, imageQuality: -5,
			watermarkOpacity: 2, maxImageHeight: NaN, maxImageWidth: Infinity, deleteMode: 'remove', masterPassword: 'no'
		}, warn);
		expect(settings).toMatchObject({
			publicRead: false, batchConcurrency: 8, imageQuality: 1, watermarkOpacity: 1,
			maxImageHeight: 0, maxImageWidth: 0, deleteMode: 'trash'
		});
		expect(settings).not.toHaveProperty('masterPassword');
		expect(warn).toHaveBeenCalledTimes(3);
	});
	it.each([null, [], 'invalid', 1])('非对象 %j 使用默认值', (value) => {
		expect(normalizeSettings(value)).toEqual(DEFAULT_SETTINGS);
	});
	it('已加密但损坏时拒绝保存，不用遗留明文覆盖', async () => {
		const write = vi.fn();
		const store = new SettingsStore(normalizeSettings({ encryptSecretKey: true, secretKey: 'old', secretKeyEncrypted: { ciphertext: 'broken' } }), write);
		expect(store.recoveryRequired).toBe(true);
		await expect(store.save({ ...store.value, prefix: 'new' })).rejects.toThrow('损坏');
		expect(write).not.toHaveBeenCalled();
	});
});

describe('serialized settings transactions', () => {
	it('捕获快照并串行保存；失败不阻塞后续保存且保持上个有效值', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let started!: () => void;
		const called = new Promise<void>((resolve) => { started = resolve; });
		const write = vi.fn().mockImplementationOnce(() => { started(); return gate; }).mockRejectedValueOnce(new Error('disk')).mockResolvedValue(undefined);
		const store = new SettingsStore({ ...DEFAULT_SETTINGS }, write);
		const input = { ...DEFAULT_SETTINGS, prefix: 'first' };
		const first = store.save(input);
		input.prefix = 'mutated';
		const second = store.save({ ...DEFAULT_SETTINGS, prefix: 'failed' });
		await called;
		expect(write).toHaveBeenCalledTimes(1);
		expect(store.value.prefix).toBe('');
		release();
		await first;
		await expect(second).rejects.toThrow('disk');
		expect(store.value.prefix).toBe('first');
		await store.save({ ...store.value, prefix: 'last' });
		expect(store.value.prefix).toBe('last');
		expect((write.mock.calls[0][0] as typeof DEFAULT_SETTINGS).prefix).toBe('first');
	});
	it('加密事务后的旧表单保存被拒绝，主备明文不可能写回', async () => {
		const write = vi.fn().mockResolvedValue(undefined);
		const plain = { ...DEFAULT_SETTINGS, secretKey: 'primary-sensitive', backupSecretKey: 'backup-sensitive', backupSecretId: 'id' };
		const store = new SettingsStore(plain, write);
		const transition = store.transact(async (current) => ({
			...current, encryptSecretKey: true, secretKey: '', backupSecretKey: '',
			secretKeyEncrypted: await encryptSecret(current.secretKey, 'password', 'primary'),
			backupSecretKeyEncrypted: await encryptSecret(current.backupSecretKey, 'password', 'backup')
		}));
		const stale = store.save({ ...plain, prefix: 'old queued save' });
		await transition;
		await expect(stale).rejects.toThrow('设置已更新');
		expect(write).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(write.mock.calls)).not.toContain('primary-sensitive');
		expect(JSON.stringify(write.mock.calls)).not.toContain('backup-sensitive');
		expect(() => serializeSettings({ ...store.value, secretKey: 'leak' })).toThrow('明文');
	});
});
