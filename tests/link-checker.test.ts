import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { LinkChecker, formatLinkCheckReport, type LinkCheckReport } from '../src/link-checker';
import type { RequestAdapter } from '../src/cos-client';
import { createEnv, makeFile, CONFIGURED } from './helpers/env';
import { page, response } from './helpers/cos';
import { deferred } from './helpers/sync';
import { editableView } from './helpers/editor';

const origin = 'https://b-125.cos.ap-guangzhou.myqcloud.com';
function setup(text: string, options = {}) {
	const env = createEnv({ ...CONFIGURED, ...options });
	const note = makeFile('notes/a.md'); env.contents.set(note, text);
	const request = vi.fn<RequestAdapter>(async () => response());
	const checker = new LinkChecker(env.app as unknown as App, env.plugin.settings, undefined, undefined, request);
	return { ...env, note, request, checker };
}
const link = (key: string) => `![a](${origin}/${key})`;
async function run(env: ReturnType<typeof setup>): Promise<LinkCheckReport> {
	const report = await env.checker.scan(); await env.checker.check(report); return report;
}

describe('FR-04 原 URL 检查', () => {
	it('分开统计重复引用、不同签名 URL 与唯一对象，失败列出所有笔记:行', async () => {
		const env = setup(`${link('a.png?sig=(one)private-tail')}\n${link('a.png?sig=(one)private-tail')}\n${link('a.png?sig=(two)private-tail')}`);
		env.request.mockResolvedValue(response(404));
		const report = await run(env);
		expect([report.referenceCount, report.links.length, report.objectCount]).toEqual([3, 2, 1]);
		expect(env.request).toHaveBeenCalledTimes(4);
		const text = formatLinkCheckReport(report);
		for (const line of [1, 2, 3]) expect(text).toContain(`notes/a.md:${line}`);
		expect(text).toContain('HTTP 404'); expect(text).not.toContain('sig='); expect(text).not.toContain('private-tail');
	});
	it('HEAD 200 不 GET，HEAD 403/405/404/网络失败回退原 URL GET 200', async () => {
		for (const status of [200, 403, 405, 404, undefined]) {
			const url = `${origin}/a.png?q-signature=original`;
			const env = setup(`![a](${url})`);
			if (status === undefined) env.request.mockRejectedValueOnce(new Error('secret network detail'));
			else env.request.mockResolvedValueOnce(response(status));
			env.request.mockResolvedValue(response(200));
			const report = await run(env);
			expect(report.links[0].status).toBe(200); expect(report.links[0].error).toBeUndefined();
			expect(env.request.mock.calls.map(([params]) => params.url)).toEqual(Array(status === 200 ? 1 : 2).fill(url));
			expect(env.request.mock.calls.every(([params]) => !params.headers?.Authorization)).toBe(true);
		}
	});
	it('过期签名仍失败，不刷新授权；网络异常不泄露底层消息', async () => {
		const env = setup(`${link('expired.png?q-signature=secret')}\n${link('network.png')}`);
		env.request.mockImplementation(async params => {
			if (params.url.includes('network')) throw new Error('Authorization=secret https://host/?token=private');
			return response(403);
		});
		const report = await run(env), text = formatLinkCheckReport(report);
		expect(report.links.map(item => item.error)).toEqual(['HTTP 403', '网络请求异常']);
		expect(text).not.toMatch(/secret|private|token=|q-signature/);
	});
	it('GET Range 206 单列，不混入严格 HTTP 200', async () => {
		const env = setup(link('a.png')); env.request.mockResolvedValueOnce(response(405)).mockResolvedValueOnce(response(206));
		const report = await run(env); expect(report.links[0].status).toBe(206);
		expect(env.request.mock.calls[1][0].headers).toEqual({ Range: 'bytes=0-0' });
		expect(formatLinkCheckReport(report)).toContain('HTTP 200：0；范围可达 HTTP 206：1');
	});
	it('全库包含排除和备份笔记，合法 CDN 纳入，外桶/外域/代码忽略', async () => {
		const env = setup(link('main.png'), { excludedFolders: 'Archive', customDomain: 'https://cdn.example', allowCustomCdnDomain: true });
		env.contents.set(makeFile('Archive/a-backup.md'), '![b](https://cdn.example/a.png)\n[a](https://unrelated.example/b.png)\n`' + link('code.png') + '`');
		env.contents.set(makeFile('other.md'), '[a](https://other.cos.ap-guangzhou.myqcloud.com/a.png)');
		const report = await run(env); expect(report.noteCount).toBe(3); expect(report.referenceCount).toBe(2);
		expect(report.links.map(item => item.key)).toEqual(['main.png', 'a.png']);
	});
	it('未授权 CDN 不纳入，异常配置域名链接令引用扫描不完整', async () => {
		const env = setup('![a](https://cdn.example/a.png)\n' + link('bad%2Fkey.png'), { customDomain: 'https://cdn.example', allowCustomCdnDomain: false });
		const report = await run(env); expect(report.referenceCount).toBe(0); expect(report.scanComplete).toBe(false);
		const list = vi.fn(async () => page([])); await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(list).not.toHaveBeenCalled(); expect(report.orphans.state).toBe('incomplete');
	});
	it('Markdown 读取失败仍检查已读链接，但不能输出确定孤儿', async () => {
		const env = setup(link('a.png')); env.contents.set(makeFile('bad.md'), 'unreadable');
		const read = env.app.vault.read.getMockImplementation()!;
		env.app.vault.read.mockImplementation(async note => { if (note.path === 'bad.md') throw new Error('disk'); return read(note); });
		const report = await run(env); expect(report.links[0].status).toBe(200); expect(report.scanComplete).toBe(false);
		await env.checker.findOrphans(report, { listObjectsPage: vi.fn(async () => page([])) });
		expect(formatLinkCheckReport(report)).not.toContain('孤儿对象：0');
	});
	it.each([1, 3, 8])('并发上限 %i，进度终态完整', async concurrency => {
		const env = setup(Array.from({ length: 12 }, (_, i) => link(`${i}.png`)).join('\n'), { batchConcurrency: concurrency });
		const entered = deferred(), release = deferred(); let active = 0, peak = 0;
		env.request.mockImplementation(async () => { active++; peak = Math.max(peak, active); if (active === concurrency) entered.resolve(); await release.promise; active--; return response(); });
		const report = await env.checker.scan(), progress = vi.fn();
		const running = env.checker.check(report, progress); await entered.promise;
		expect(peak).toBe(concurrency); release.resolve(); await running;
		expect(peak).toBe(concurrency); expect(report.checksComplete).toBe(true);
		expect(progress).toHaveBeenLastCalledWith({ phase: 'check', completed: 12, total: 12 });
	});
	it('取消不再发起 GET 回退或新 URL 请求，等待在途 HEAD 收尾', async () => {
		const env = setup(`${link('a.png')}\n${link('b.png')}`, { batchConcurrency: 1 });
		const entered = deferred(), release = deferred();
		env.request.mockImplementation(async () => { entered.resolve(); await release.promise; return response(403); });
		const report = await env.checker.scan(), running = env.checker.check(report); await entered.promise; env.checker.cancel(); release.resolve(); await running;
		expect(env.request).toHaveBeenCalledTimes(1); expect(report.cancelled).toBe(true); expect(report.checksComplete).toBe(false);
		expect(formatLinkCheckReport(report)).toContain('未完成：1');
	});
	it('扫描取消标记不完整，无任何对象请求', async () => {
		const env = setup(link('a.png')); env.checker.cancel(); const report = await run(env);
		expect(report.scanComplete).toBe(false); expect(report.cancelled).toBe(true); expect(env.request).not.toHaveBeenCalled();
	});
});

describe('FR-04 孤儿完整分页与只读保护', () => {
	it('完整多页减去所有引用 key，404 也算已引用；目录/前缀外排除，key 解码一次', async () => {
		const env = setup(link('images/a%2520.png'), { prefix: 'images' }); env.request.mockResolvedValue(response(404));
		const report = await run(env);
		const list = vi.fn().mockResolvedValueOnce(page([{ key: 'images/a%20.png', size: 5 }, { key: 'images/', size: 0 }], true, 'next'))
			.mockResolvedValueOnce(page([{ key: 'images/孤儿(1).png', size: 7 }, { key: 'images/b.png', size: 11 }, { key: 'images-other/no.png', size: 30 }]));
		await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(list.mock.calls).toEqual([['images/', '', 500], ['images/', 'next', 500]]);
		expect(report.orphans).toMatchObject({ state: 'complete', totalBytes: 18, objects: [{ key: 'images/孤儿(1).png', size: 7 }, { key: 'images/b.png', size: 11 }] });
		expect(formatLinkCheckReport(report)).toContain('孤儿对象：2；总字节：18');
		for (const method of [env.app.vault.modify, env.app.vault.process, env.app.vault.createBinary, env.app.vault.delete, env.app.fileManager.trashFile]) expect(method).not.toHaveBeenCalled();
	});
	it('ListObjects 403 明确提示权限，主链接结果仍完整', async () => {
		const env = setup(link('a.png')), report = await run(env);
		await env.checker.findOrphans(report, { listObjectsPage: vi.fn(async () => response(403)) });
		expect(report.orphans.state).toBe('denied'); expect(report.checksComplete).toBe(true); expect(report.links[0].status).toBe(200);
		expect(formatLinkCheckReport(report)).toContain('缺少 ListBucket/ListObjects 权限');
	});
	it.each(['http', 'network', 'marker', 'xml', 'cancel'])('中途页 %s 不发布部分清单或总量', async failure => {
		const env = setup(link('a.png')), report = await run(env);
		const list = vi.fn().mockResolvedValueOnce(page([{ key: 'candidate.png', size: 10 }], true, 'next'));
		list.mockImplementationOnce(async () => {
			if (failure === 'network') throw new Error('network');
			if (failure === 'cancel') { env.checker.cancel(); return page([]); }
			if (failure === 'marker') return page([], true, 'next');
			return response(failure === 'http' ? 500 : 200);
		});
		await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(report.orphans.state).toBe('incomplete'); expect(report.orphans.objects).toEqual([]); expect(formatLinkCheckReport(report)).not.toContain('孤儿对象：');
	});
	it('引用内容/笔记集合变化时撤销确定孤儿结果', async () => {
		for (const change of ['text', 'new-note']) {
			const env = setup(link('a.png')), report = await run(env);
			const list = vi.fn(async () => {
				if (change === 'text') env.contents.set(env.note, link('candidate.png'));
				else env.contents.set(makeFile('new.md'), link('candidate.png'));
				return page([{ key: 'candidate.png', size: 10 }]);
			});
			await env.checker.findOrphans(report, { listObjectsPage: list });
			expect(report.orphans.state).toBe('incomplete'); expect(report.orphans.objects).toEqual([]);
		}
	});
	it('无 NextMarker 时沿用页末 key，列举重复对象只计一次', async () => {
		const env = setup(link('a.png')), report = await run(env);
		const object = { key: 'b.png', size: 8 };
		const list = vi.fn().mockResolvedValueOnce(page([object], true)).mockResolvedValueOnce(page([object]));
		await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(list.mock.calls[1]).toEqual(['', 'b.png', 500]);
		expect(report.orphans).toMatchObject({ state: 'complete', objects: [object], totalBytes: 8 });
	});
	it('孤儿快照复查读取失败/取消时不发布清单', async () => {
		for (const condition of ['read-failed', 'cancel']) {
			const env = setup(link('a.png')), report = await run(env);
			const list = vi.fn(async () => {
				env.app.vault.read.mockImplementationOnce(async () => {
					if (condition === 'read-failed') throw new Error('disk');
					env.checker.cancel(); return env.contents.get(env.note)!;
				});
				return page([{ key: 'b.png', size: 8 }]);
			});
			await env.checker.findOrphans(report, { listObjectsPage: list });
			expect(report.orphans.state).toBe('incomplete'); expect(report.orphans.objects).toEqual([]);
		}
	});
});

describe('B1 complete reference coverage before orphan publication', () => {
	it('逐篇异步复查期间已复查笔记新增未保存引用，不发布确定孤儿清单', async () => {
		const env = setup('plain'); const view = editableView(env, env.note, 'plain');
		const other = makeFile('other.md'); env.contents.set(other, 'other'); const report = await env.checker.scan();
		const read = env.app.vault.read.getMockImplementation()!;
		env.app.vault.read.mockImplementation(async note => { if (note === other) view.editor.setValue(link('assets/pic.png')); return read(note); });
		await env.checker.findOrphans(report, { listObjectsPage: vi.fn(async () => page([{ key: 'assets/pic.png', size: 5 }])) });
		expect(report.orphans.state).toBe('incomplete'); expect(report.orphans.objects).toEqual([]);
	});
	it.each([
		`[${link('assets/pic.png')}](https://example.com)`,
		`[${link('assets/pic\\.png')}](https://example.com)`,
		link('assets/pic&#46;png'),
		link('assets/pic&#x2E;png'),
		`![pic][shared]\n[shared]: ${origin}/assets/pic&#46;png`,
		`![pic][shared]\n[shared]: ${origin}/assets/pic.png`,
		`![shared][]\n[shared]: <${origin}/assets/pic.png>`,
		`![shared]\n[shared]: ${origin}/assets/pic.png`,
	])('嵌套/引用式 COS 图片不会被误报为孤儿：%s', async text => {
		const env = setup(''); env.contents.set(makeFile('Archive/other.md'), text);
		const report = await env.checker.scan(); expect(report.scanComplete).toBe(true); expect(report.referenceCount).toBe(1); expect(report.links[0].key).toBe('assets/pic.png');
		await env.checker.findOrphans(report, { listObjectsPage: vi.fn(async () => page([{ key: 'assets/pic.png', size: 5 }, { key: 'unused.png', size: 7 }])) });
		expect(report.orphans).toMatchObject({ state: 'complete', objects: [{ key: 'unused.png', size: 7 }] });
	});
	it.each(['![pic][unknown]', `![broken](${origin}/assets/pic.png`, link('assets/pic&unknown;png'), link('assets/pic&#x110000;png'), link('assets/pic&#0;png')])('无法证明完整的语法不发布确定清单：%s', async text => {
		const env = setup(text), report = await env.checker.scan(), list = vi.fn(async () => page([{ key: 'assets/pic.png', size: 5 }]));
		expect(report.scanComplete).toBe(false); await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(list).not.toHaveBeenCalled(); expect(report.orphans.state).toBe('incomplete'); expect(report.orphans.objects).toEqual([]);
	});
	it('HTML img 标签不作为图片引用（用户约定），不导致扫描不完整', async () => {
		const env = setup(`<img src="${origin}/assets/pic.png">`); const report = await env.checker.scan();
		expect(report.scanComplete).toBe(true); expect(report.referenceCount).toBe(0);
	});
	it.each(['assets/pic\\.png', 'assets/pic&#46;png', 'assets/pic&#x2e;png'])('未保存的 %s 引用与滞后元数据组合不发布确定清单', async destination => {
		const env = setup('old disk'); editableView(env, env.note, link(destination)); env.contents.set(env.note, 'old disk');
		Object.assign(env.app.metadataCache, { resolvedLinks: {} });
		const report = await env.checker.scan(), list = vi.fn(async () => page([{ key: 'assets/pic.png', size: 5 }]));
		expect(report.scanComplete).toBe(false); await env.checker.findOrphans(report, { listObjectsPage: list });
		expect(list).not.toHaveBeenCalled(); expect(report.orphans).toMatchObject({ state: 'incomplete', objects: [] });
	});
});
