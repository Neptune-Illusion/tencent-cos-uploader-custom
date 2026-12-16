import { describe, expect, it, vi } from 'vitest';
import { BatchRunner, describePolicy, formatBatchPlan, formatBatchReport, type BatchProgress } from '../src/batch-runner';
import { batchConcurrency, Semaphore } from '../src/operation-control';
import { TencentCosUploader } from '../src/uploader';
import { NoteSyncService } from '../src/note-sync-service';
import { NoteTransaction } from '../src/note-transaction';
import type { App } from 'obsidian';
import { fakeCos, settings } from './helpers/cos';
import { deferred, syncEnv } from './helpers/sync';
import { createEnv, makeFile } from './helpers/env';

function twoNotes() {
	const env = syncEnv({ batchConcurrency: 1, deleteLocalAfterUpload: true });
	const other = makeFile('notes/other.md'); env.files.push(other); env.contents.set(other, '![[assets/pic.png]] ![[missing.png]]');
	env.contents.set(env.note, '![[assets/pic.png]] ![[missing.png]]');
	return { ...env, other, runner: new BatchRunner(env.app as unknown as App, env.service) };
}
describe('FR-03 readonly planning', () => {
	it('只读预演统计本地/COS/外链、去重未知、体量未知、规则与备份分别统计', async () => {
		const env = twoNotes(); const excluded = makeFile('Archive/excluded.md'), backup = makeFile('x-backup.md');
		env.files.push(excluded, backup); env.contents.set(excluded, '![[assets/pic.png]]'); env.contents.set(backup, '![[assets/pic.png]]');
		env.service.settings.excludedFolders = 'Archive'; Object.assign(env.pic, { stat: { size: 5 } });
		env.contents.set(env.note, '![[assets/pic.png]] ![[assets/pic.png]] ![external](https://external/x.png) ![cos](https://cos/x.png)');
		const plan = await env.runner.plan('upload');
		expect(plan).toMatchObject({ excludedNotes: 1, backupNotes: 1, localReferences: 4, externalReferences: 1, uniqueResources: 3, knownBytes: 5, unknownSizes: 2, predictableHits: null });
		expect(formatBatchPlan(plan)).toContain('未知'); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.readBinary).not.toHaveBeenCalled();
		expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.app.vault.createBinary).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('下载包含上传排除笔记及备份笔记；扫描失败明确记录', async () => {
		const env = twoNotes(); env.service.settings.excludedFolders = 'notes';
		const backup = makeFile('x-backup.md'); env.contents.set(backup, '![a](https://cos/a.png)'); env.files.push(backup);
		env.contents.set(env.note, '![b](https://cos/b.png)'); env.app.vault.read.mockRejectedValueOnce(new Error('read fail'));
		const plan = await env.runner.plan('download'); expect(plan.excludedNotes).toBe(0); expect(plan.backupNotes).toBe(0); expect(plan.failures).toHaveLength(1);
		expect(plan.notes.some(x => x.note === backup)).toBe(true); expect(env.uploader.downloadObject).not.toHaveBeenCalled();
	});
	it.each(['off', 'trash', 'permanent'] as const)('确认文案使用同一策略快照 %s', mode => {
		const env = twoNotes(); env.service.settings.deleteLocalAfterUpload = mode !== 'off'; env.service.settings.deleteMode = mode === 'permanent' ? mode : 'trash';
		const text = describePolicy(env.service.settings);
		expect(text).toContain(mode === 'off' ? '不删除本地附件' : mode === 'trash' ? '回收站' : '永久删除，不可恢复');
		env.service.settings.verifyAfterUpload = false; expect(describePolicy(env.service.settings)).toContain('返回 200'); expect(describePolicy(env.service.settings)).toContain('未启用完整性校验');
	});
});
describe('FR-03 cancelling and natural recovery', () => {
	it('已请求取消不调度任何笔记，所有引用计为取消', async () => {
		const env = twoNotes(); const plan = await env.runner.plan('upload'); env.runner.cancel(); const report = await env.runner.run(plan);
		expect(report).toMatchObject({ success: 0, failed: 0, cancelled: 4, processedNotes: 0 }); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
	it('在途引用收尾后一次提交；新引用/新篇不调度，取消不开始删除', async () => {
		const env = twoNotes(), entered = deferred(), release = deferred(); const original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation(async (...args) => { entered.resolve(); await release.promise; return original(...args); });
		const plan = await env.runner.plan('upload'); const running = env.runner.run(plan); await entered.promise; env.runner.cancel(); release.resolve(); const report = await running;
		expect(report).toMatchObject({ success: 1, failed: 0, cancelled: 3, processedNotes: 1 }); expect(report.success + report.failed + report.cancelled).toBe(report.totalReferences);
		expect(env.app.vault.process).toHaveBeenCalledTimes(1); expect(env.contents.get(env.other)).toBe('![[assets/pic.png]] ![[missing.png]]'); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('提交期间取消等待已有提交完成，保持单篇一次写入', async () => {
		const env = twoNotes(), entered = deferred(), release = deferred(); const original = env.app.vault.modify.getMockImplementation()!;
		env.app.vault.modify.mockImplementationOnce(async (...args) => { entered.resolve(); await release.promise; return original(...args); });
		const plan = await env.runner.plan('upload'), running = env.runner.run(plan); await entered.promise; env.runner.cancel(); release.resolve(); const report = await running;
		expect(report).toMatchObject({ success: 1, failed: 1, cancelled: 2 }); expect(env.app.vault.process).toHaveBeenCalledTimes(1); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it('执行复查排除规则，不上传新变成排除的笔记', async () => {
		const env = twoNotes(); env.service.settings.excludedTags = 'private'; const plan = await env.runner.plan('upload');
		env.contents.set(env.note, `${env.contents.get(env.note)}\n#private`); const report = await env.runner.run(plan);
		expect(report.skipped).toBe(2); expect(env.uploader.uploadFile).toHaveBeenCalledTimes(1); expect(env.contents.get(env.note)).toContain('![[assets/pic.png]]');
	});
	it('失败只保留原文；第二次只重试失败引用', async () => {
		const env = twoNotes(); const plan = await env.runner.plan('upload'); const first = await env.runner.run(plan);
		expect(first).toMatchObject({ success: 2, failed: 2, cancelled: 0 }); expect(first.failures.every(f => f.line === 1 && !!f.notePath)).toBe(true);
		const before = env.uploader.uploadFile.mock.calls.length; const missing = makeFile('assets/missing.png'); env.files.push(missing); env.bytes.set(missing.path, new ArrayBuffer(3));
		const retry = new BatchRunner(env.app as unknown as App, env.service); const second = await retry.run(await retry.plan('upload'));
		expect(second).toMatchObject({ success: 2, failed: 0 }); expect(env.uploader.uploadFile.mock.calls.length - before).toBe(2);
		expect(env.uploader.uploadFile.mock.calls.slice(before).every(([file]) => file.name === 'missing.png')).toBe(true);
	});
	it('所有笔记完成后再统一扫描并清理共享附件一次', async () => {
		const env = twoNotes(); env.contents.set(env.note, '![[assets/pic.png]]'); env.contents.set(env.other, '![[assets/pic.png]]');
		await env.runner.run(await env.runner.plan('upload'));
		expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(env.pic);
		expect(env.app.fileManager.trashFile.mock.invocationCallOrder[0]).toBeGreaterThan(env.app.vault.process.mock.invocationCallOrder[1]);
	});
	it('文本冲突单篇不提交，报告已上传未提交；其它篇继续', async () => {
		const env = twoNotes(), original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementationOnce(async (...args) => { env.contents.set(env.note, 'user edit'); return original(...args); });
		const report = await env.runner.run(await env.runner.plan('upload'));
		expect(env.contents.get(env.note)).toBe('user edit'); expect(report.uncommittedCount).toBe(1); expect(report.success).toBe(1);
		expect(report.failures.some(f => f.stage === 'commit')).toBe(true); expect(formatBatchReport(report)).toContain('已上传未提交资源 1');
	});
	it('持续报告进度，签名 query 与敏感字段从复制报告剔除', async () => {
		const env = twoNotes(); env.contents.set(env.note, '![a](https://external/a.png?q-signature=secret)');
		const { requestUrl } = await import('obsidian'); vi.mocked(requestUrl).mockRejectedValueOnce(new Error('GET https://external/a.png?q-signature=secret Authorization=topsecret'));
		const progress: BatchProgress[] = []; const report = await env.runner.run(await env.runner.plan('upload'), p => progress.push(p));
		expect(progress.length).toBeGreaterThanOrEqual(2); expect(progress.at(-1)?.processedNotes).toBe(2);
		const formatted = formatBatchReport(report); expect(formatted).not.toContain('secret'); expect(formatted).not.toContain('?q-'); expect(formatted).toContain('prepare');
	});
});
describe('FR-03 concurrency shared by primary and backup network', () => {
	it.each([1, 3, 8])('实际请求峰值受 %i 限制；每篇按源码顺序', async concurrency => {
		const config = settings({ batchConcurrency: concurrency, dedupeByHash: false, enableBackupBucket: true, backupBucket: 'backup-125', backupRegion: 'ap-beijing' });
		const env = createEnv(config), server = fakeCos(config), full = deferred(), release = deferred();
		const notes = Array.from({ length: concurrency + 1 }, (_, n) => makeFile(`notes/${n}.md`));
		const images = notes.flatMap((_, n) => [makeFile(`assets/${n}-a.png`), makeFile(`assets/${n}-b.png`)]);
		for (let n = 0; n < notes.length; n++) env.contents.set(notes[n], `![[assets/${n}-a.png]] ![[assets/${n}-b.png]]`);
		env.app.vault.getFiles.mockReturnValue([...notes, ...images]);
		let active = 0, maximum = 0;
		const request = server.request.getMockImplementation()!;
		server.request.mockImplementation(async params => { active++; maximum = Math.max(maximum, active); if (active === concurrency) full.resolve(); await release.promise; try { return await request(params); } finally { active--; } });
		const uploader = new TencentCosUploader(config, { request: server.request });
		const service = new NoteSyncService(env.app as unknown as App, new NoteTransaction(env.app as unknown as App), uploader, config, () => undefined, () => 0, () => undefined);
		const runner = new BatchRunner(env.app as unknown as App, service), plan = await runner.plan('upload'); const running = runner.run(plan);
		await full.promise; expect(maximum).toBe(concurrency); release.resolve(); const report = await running;
		expect(maximum).toBeLessThanOrEqual(concurrency); expect(report.success).toBe(notes.length * 2); expect(report.backupUploadedObjectCount).toBe(notes.length * 2);
		for (const note of notes) expect(env.contents.get(note)).not.toContain('![[assets/');
	});
	it.each([[0, 1], [9, 8], [3.8, 3], [NaN, 3], [Infinity, 3]])('归一并发 %s → %s', (raw, expected) => expect(batchConcurrency(raw)).toBe(expected));
	it('共享信号量失败会释放，不在网络槽位内等待嵌套关键链', async () => {
		const limiter = new Semaphore(1), release = deferred(), entered = deferred();
		const a = limiter.run(async () => { entered.resolve(); await release.promise; throw new Error('failed'); }).catch(() => undefined); await entered.promise;
		let ran = false; const b = limiter.run(async () => { ran = true; }); expect(ran).toBe(false); release.resolve(); await a; await b; expect(ran).toBe(true);
	});
});

describe('batch transfer edge accounting', () => {
	it('重复失败引用只尝试传输一次，失败位置逐一报告', async () => {
		const env = twoNotes(); env.contents.set(env.note, '![[assets/pic.png]] ![[assets/pic.png]]'); env.contents.delete(env.other);
		env.uploader.uploadFile.mockRejectedValueOnce(new Error('HTTP 403'));
		const report = await env.runner.run(await env.runner.plan('upload')); expect(report.failed).toBe(2); expect(env.uploader.uploadFile).toHaveBeenCalledTimes(1); expect(report.failures.map(f => f.httpStatus)).toEqual([403, 403]);
	});
	it('PUT 200 后校验失败仍报告未提交对象；原文保持', async () => {
		const env = twoNotes(); env.contents.delete(env.other); env.contents.set(env.note, '![[assets/pic.png]]');
		env.uploader.uploadFile.mockImplementationOnce((_file, _note, options) => { options?.onPut?.('primary'); return Promise.reject(new Error('完整性校验失败 [HTTP 404]')); });
		const report = await env.runner.run(await env.runner.plan('upload')); expect(report).toMatchObject({ success: 0, failed: 1, uncommittedCount: 1, uploadedObjectCount: 1 });
		expect(report.failures[0]).toMatchObject({ stage: 'verify', httpStatus: 404 }); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
	it('预演后文本增加引用时刷新总数，终态计数守恒', async () => {
		const env = twoNotes(); const plan = await env.runner.plan('upload'); env.contents.set(env.note, env.contents.get(env.note) + ' ![[another-missing.png]]');
		const report = await env.runner.run(plan); expect(report.totalReferences).toBe(5); expect(report.success + report.failed + report.cancelled + report.skipped).toBe(5);
	});
	it('取消索引页后不调度 PUT，取消不误报上传失败', async () => {
		const config = settings({ batchConcurrency: 1 }), server = fakeCos(config), env = createEnv(config), entered = deferred(), release = deferred();
		const note = makeFile('n.md'), pic = makeFile('a.png'); env.contents.set(note, '![[a.png]] ![[a.png]]'); env.app.vault.getFiles.mockReturnValue([note, pic]);
		const request = server.request.getMockImplementation()!;
		server.request.mockImplementation(async params => { if (new URL(params.url).searchParams.has('max-keys')) { entered.resolve(); await release.promise; } return request(params); });
		const service = new NoteSyncService(env.app as unknown as App, new NoteTransaction(env.app as unknown as App), new TencentCosUploader(config, { request: server.request }), config, () => undefined, () => 0, () => undefined);
		const runner = new BatchRunner(env.app as unknown as App, service); const run = runner.run(await runner.plan('upload')); await entered.promise; runner.cancel(); release.resolve(); const report = await run;
		expect(report).toMatchObject({ success: 0, failed: 0, cancelled: 2 }); expect(server.puts()).toHaveLength(0); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
});

describe('batch vault scale', () => {
	it('600 篇/2000 引用：计划让出事件循环，按篇一次提交，引用计数正确', async () => {
		const env = syncEnv({ batchConcurrency: 8 }); env.contents.clear();
		for (let n = 0; n < 600; n++) { const note = makeFile(`notes/${n}.md`); env.files.push(note); env.contents.set(note, Array(n < 200 ? 4 : 3).fill('![[assets/pic.png]]').join('\n')); }
		const runner = new BatchRunner(env.app as unknown as App, env.service); const plan = await runner.plan('upload'); expect(plan.localReferences).toBe(2000); expect(plan.uniqueResources).toBe(1);
		const result = await runner.run(plan); expect(result).toMatchObject({ totalNotes: 600, success: 2000, failed: 0, cancelled: 0 }); expect(env.app.vault.process).toHaveBeenCalledTimes(600); expect(env.uploader.uploadFile).toHaveBeenCalledTimes(600);
	});
});
