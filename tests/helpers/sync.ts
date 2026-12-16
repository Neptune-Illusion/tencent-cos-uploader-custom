import { vi } from 'vitest';
import type { App } from 'obsidian';
import type { TencentCosSettings } from '../../src/types';
import type { TencentCosUploader } from '../../src/uploader';
import { NoteSyncService } from '../../src/note-sync-service';
import { NoteTransaction } from '../../src/note-transaction';
import { TencentCosUploader as FakeUploader } from '../mocks/uploader';
import { createEnv, CONFIGURED, makeFile } from './env';

export function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
export function syncEnv(settings: Partial<TencentCosSettings> = {}) {
	const env = createEnv({ ...CONFIGURED, ...settings });
	const note = makeFile('notes/n.md'), pic = makeFile('assets/pic.png');
	const files = [note, pic];
	const bytes = new Map<string, ArrayBuffer>([[pic.path, new TextEncoder().encode('image').buffer]]);
	env.contents.set(note, '![[assets/pic.png]]');
	env.app.vault.getFiles.mockImplementation(() => files);
	env.app.vault.getAbstractFileByPath.mockImplementation(path => files.find(f => f.path === path) ?? null);
	env.app.vault.readBinary.mockImplementation(async (file?: { path: string }) => bytes.get(file?.path ?? '') ?? new ArrayBuffer(0));
	env.app.vault.createBinary.mockImplementation(async (path, data) => { if (files.some(f => f.path === path)) throw new Error('exists'); const file = makeFile(path); files.push(file); bytes.set(path, data); return file; });
	env.app.fileManager.trashFile.mockImplementation(async () => undefined);
	const uploader = new FakeUploader(env.plugin.settings), transaction = new NoteTransaction(env.app as unknown as App);
	let revision = 0;
	const active = vi.fn();
	const marked = new Set<string>();
	const service = new NoteSyncService(env.app as unknown as App, transaction, uploader as unknown as TencentCosUploader, { ...env.plugin.settings }, active, () => revision, path => marked.add(path));
	return { ...env, service, uploader, transaction, note, pic, files, bytes, marked, active, changeRevision: () => { revision++; } };
}
