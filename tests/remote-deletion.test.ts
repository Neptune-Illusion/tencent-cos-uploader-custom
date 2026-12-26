import { describe, expect, it, vi } from 'vitest';
import { RemoteDeletionCoordinator, type RemoteDeletionAdapter } from '../src/remote-deletion';

function fixture() {
	let revision = 1, generation = 1;
	const files = new Map([['a.md', '![](https://bucket.cos.ap-beijing.myqcloud.com/img/shared.png)'], ['x.canvas', '{"text":"https://bucket.cos.ap-beijing.myqcloud.com/img/other.png"}']]);
	const archived: string[] = [];
	const adapter: RemoteDeletionAdapter = {
		listNotes: () => [...files.keys()], readNote: async path => files.get(path)!,
		getEditorTexts: () => [], getRevision: () => revision, getGeneration: () => generation,
		getSettings: () => ({ bucket: 'bucket', region: 'ap-beijing', prefix: '', customDomain: '', allowCustomCdnDomain: false, publicRead: true, expiration: 60 }),
		getFingerprint: () => 'bucket/prefix', getCandidates: async () => [],
		checkProtection: async () => true,
		archiveObject: async (key, _guard) => { archived.push(key); },
	};
	return { adapter, coordinator: new RemoteDeletionCoordinator(adapter, { gracePeriodMs: 0 }), files, archived, changeRevision: () => { revision++; }, changeGeneration: () => { generation++; } };
}

describe('RemoteDeletionCoordinator', () => {
	it('exposes protection check and cancels delayed cleanup', async () => {
		const f = fixture();
		const check = await f.coordinator.checkProtection();
		expect(check).toBe(true);
		const pending = f.coordinator.archive(['img/free.png'], [], 50);
		f.coordinator.cancelPending();
		expect(await pending).toMatchObject({ archived: [] });
	});
	it('only archives explicitly listed candidates and rejects keys outside the frozen prefix', async () => {
		const f = fixture();
		const settings = f.adapter.getSettings();
		f.adapter.getSettings = () => ({ ...settings, prefix: 'img' });
		f.adapter.getFingerprint = () => 'bucket/img';
		await expect(f.coordinator.archive(['img/free.png', 'other.png'])).resolves.toMatchObject({ archived: ['img/free.png'] });
		expect(f.archived).toEqual(['img/free.png']);
	});
	it('scans vault text and excludes references from deletion candidates', async () => {
		const f = fixture();
		const result = await f.coordinator.review(['img/shared.png', 'img/other.png', 'img/free.png']);
		expect(result).toMatchObject({ safe: ['img/free.png'], shared: ['img/shared.png', 'img/other.png'], complete: true });
	});
	it('fails closed when a note read fails', async () => {
		const f = fixture(); f.files.delete('a.md');
		const original = f.coordinator;
		const result = await original.review(['img/free.png'], { readNote: async () => { throw new Error('read failed'); } });
		expect(result).toMatchObject({ safe: [], complete: false });
	});
	it('rejects a scan when the vault changes during it', async () => {
		const f = fixture();
		const result = await f.coordinator.review(['img/free.png'], { afterRead: f.changeRevision });
		expect(result).toMatchObject({ safe: [], complete: false, reason: 'vault-changed' });
	});
	it('requires explicit review before archiving shared references and archives only after a fresh scan', async () => {
		const f = fixture();
		await expect(f.coordinator.archive(['img/shared.png'])).resolves.toMatchObject({ archived: [], shared: ['img/shared.png'] });
		expect(f.archived).toEqual([]);
		await expect(f.coordinator.archive(['img/free.png'])).resolves.toMatchObject({ archived: ['img/free.png'] });
	});
	it('rejects stale config generation before archive', async () => {
		const f = fixture();
		f.adapter.readNote = async path => { f.changeGeneration(); return f.files.get(path)!; };
		const result = await f.coordinator.archive(['img/free.png']);
		expect(result).toMatchObject({ archived: [], complete: false, reason: 'config-changed' });
	});
});
