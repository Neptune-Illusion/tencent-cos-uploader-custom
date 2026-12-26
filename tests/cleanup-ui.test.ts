import { beforeEach, expect, it, vi } from 'vitest';
import { ButtonComponent, Modal, Setting } from './mocks/obsidian';
import { addCleanupAction, confirmSharedImage, selectOrphans } from '../src/cleanup-ui';

const app = {} as never;
const scope = { state: 'complete', recycle: 'native-verified', bucket: 'primary', vaultName: 'Notes' } as const;
const shared = { ...scope, key: 'photo.png', references: ['still-used.md'] };

beforeEach(() => {
	Setting.instances = [];
	ButtonComponent.instances = [];
	Modal.lastInstance = null;
});

it('requires explicit consent for each shared image; closing retains it', async () => {
	const first = confirmSharedImage(app, shared);
	expect(JSON.stringify(Modal.lastInstance?.contentEl.createDiv.mock.calls)).toContain('cos-cleanup-references');
	Modal.lastInstance?.close();
	await expect(first).resolves.toBe(false);
	const next = confirmSharedImage(app, { ...shared, key: 'other.png' });
	ButtonComponent.instances[3].clickHandler?.();
	await expect(next).resolves.toBe(true);
});

it('blocks incomplete scans and unverified native recycling', async () => {
	await expect(confirmSharedImage(app, { ...shared, state: 'incomplete' })).resolves.toBe(false);
	await expect(confirmSharedImage(app, { ...shared, recycle: 'unknown' })).resolves.toBe(false);
	expect(Modal.lastInstance).toBeNull();
});

const report = { ...scope, scanId: 'scan', snapshotHash: 'snapshot', configFingerprint: 'config', objects: [
	{ key: 'first.png', referenceCount: 0, status: 'eligible' },
	{ key: 'second.png', referenceCount: 0, status: 'eligible' },
	{ key: 'shared.png', referenceCount: 1, status: 'eligible' },
	{ key: 'unknown.png', referenceCount: null, status: 'retained-unknown' },
] } as const;

it('offers only verified orphans and submits only explicit selections', async () => {
	const result = selectOrphans(app, report);
	const rows = Setting.instances.filter(row => row.toggle);
	expect(rows.map(row => row.name)).toEqual(['first.png', 'second.png']);
	await rows[1].toggle?.changeHandler?.(true);
	const submit = Setting.instances.find(row => row.button)?.button;
	expect(submit?.disabled).toBe(false);
	await submit?.clickHandler?.();
	await expect(result).resolves.toEqual(['second.png']);
});

it('discards selections on close and rejects stale reports', async () => {
	await expect(selectOrphans(app, { ...report, state: 'stale' })).resolves.toEqual([]);
	expect(Modal.lastInstance).toBeNull();
	const result = selectOrphans(app, report);
	await Setting.instances.find(row => row.toggle)?.toggle?.changeHandler?.(true);
	Modal.lastInstance?.close();
	await expect(result).resolves.toEqual([]);
});

it('stops before scanning when backend protection is disabled', async () => {
	const backend = { checkProtection: vi.fn(async () => false), scanOrphans: vi.fn(), cleanupSelected: vi.fn() };
	addCleanupAction(app, {} as HTMLElement, backend);
	const scan = Setting.instances.find(row => row.name === '清理云端孤立图片')?.button;
	await scan?.clickHandler?.();
	expect(backend.checkProtection).toHaveBeenCalledOnce();
	expect(backend.scanOrphans).not.toHaveBeenCalled();
});

it('calls cancelPending while scan is waiting', async () => {
	let resolveScan!: (report: ReturnType<typeof reportFixture>) => void;
	const backend = {
		checkProtection: vi.fn(async () => true),
		scanOrphans: vi.fn(() => new Promise<ReturnType<typeof reportFixture>>(resolve => { resolveScan = resolve; })),
		cleanupSelected: vi.fn(),
		cancelPending: vi.fn(),
	};
	addCleanupAction(app, {} as HTMLElement, backend);
	const row = Setting.instances.find(entry => entry.name === '清理云端孤立图片');
	const pending = row?.button?.clickHandler?.();
	await Promise.resolve();
	await Setting.instances.find(entry => entry.name === '取消云端回收等待')?.button?.clickHandler?.();
	expect(backend.cancelPending).toHaveBeenCalledOnce();
	resolveScan(reportFixture());
	await Promise.resolve();
	Modal.lastInstance?.close();
	await pending;
});

function reportFixture() {
	return { ...scope, scanId: 'scan', snapshotHash: 'snapshot', configFingerprint: 'config', objects: [] as const };
}
