import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIGURED, createEnv, makeFile } from './helpers/env';
import { editableView } from './helpers/editor';
import { deferred } from './helpers/sync';
import { TencentCosUploader as FakeUploader } from './mocks/uploader';
import { Notice } from './mocks/obsidian';
import { confirmOperation, showBatchReport } from './mocks/modal';
import { fakeCos } from './helpers/cos';
import { md5ArrayBuffer } from '../src/hash';

vi.mock('../src/uploader', () => import('./mocks/uploader'));
vi.mock('../src/modal', () => import('./mocks/modal'));
vi.mock('../src/image-resizer', () => import('./mocks/image-resizer'));

const command = (env: ReturnType<typeof createEnv>) => env.pluginMocks.addCommand.mock.calls.find(([item]) => item.id === 'upload-current-note-images-to-cos')![0].callback();
beforeEach(() => { Notice.reset(); FakeUploader.reset(); vi.mocked(confirmOperation).mockResolvedValue(true); });
async function setup(options = {}) {
	const env = createEnv({ ...CONFIGURED, ...options }); await env.plugin.onload(); const uploader = env.useFakeUploader();
	const note = makeFile('notes/a.md'), other = makeFile('notes/b.md');
	env.app.workspace.getActiveFile.mockReturnValue(note);
	const files = [note, other]; env.app.vault.getFiles.mockReturnValue(files);
	return { ...env, note, other, uploader, files };
}

describe('FR-11 当前笔记图片命令', () => {
	it('仅当前笔记本地真实图片：wiki 子目录/Markdown/普通链接；PDF/媒体/外链/COS/代码逐字保留', async () => {
		const env = await setup({ enableFileUpload: true, allowedFileExtensions: 'pdf,mp4,mp3,zip,md' });
		const wiki = makeFile('assets/子目录/中文（版）,图(1).PNG'), markdown = makeFile('assets/local image.jpg');
		env.files.push(wiki, markdown, ...['doc.pdf', 'video.mp4', 'music.mp3', 'archive.zip'].map(makeFile));
		const preserved = ['![[doc.pdf]]', '[pdf](doc.pdf)', '![[video.mp4]]', '[music](music.mp3)', '[zip](archive.zip)', '[[notes/b.md]]', '![external](https://example.com/a.png)', '![cos](https://cos/a.png)', '`![[assets/local image.jpg]]`'].join('\n');
		env.contents.set(env.note, `前\n![[${wiki.path}|300]]\n![m](<assets/local image.jpg>)\n[p](assets/local%20image.jpg)\n${preserved}\n后`);
		env.contents.set(env.other, `![[${wiki.path}]]`);
		await command(env);
		const text = env.contents.get(env.note)!;
		expect(text).toContain('![中文（版）,图(1)*300]'); expect(text).toContain('![localimage](https://cos/localimage.jpg)');
		expect(text).toContain(preserved); expect(env.contents.get(env.other)).toBe(`![[${wiki.path}]]`);
		expect(env.uploader.uploadFile).toHaveBeenCalledTimes(2); expect(env.app.vault.process).toHaveBeenCalledTimes(1);
	});
	it.each(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tif', 'tiff', 'PNG'])('沿用图片扩展名集合 %s', async extension => {
		const env = await setup(); const file = makeFile(`assets/a.${extension}`); env.files.push(file); env.contents.set(env.note, `[[${file.path}]]`);
		await command(env); expect(env.contents.get(env.note)).toContain(`https://cos/a.${extension}`); expect(env.uploader.uploadFile).toHaveBeenCalledTimes(1);
	});
	it.each(['none', 'pdf'])('无活动笔记/非 md (%s) 零请求写删', async kind => {
		const env = await setup(); env.app.workspace.getActiveFile.mockReturnValue(kind === 'none' ? null : makeFile('a.pdf'));
		await command(env); expect(Notice.messages).toContain(kind === 'none' ? '没有活动笔记' : '当前文件不是 Markdown 笔记');
		expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.readBinary).not.toHaveBeenCalled(); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
	});
	it.each([{ excludedFolders: 'notes' }, { excludedTags: 'private' }])('排除笔记不解锁、不读附件、不写删 %j', async options => {
		const env = await setup(options); editableView(env, env.note, '![[a.png]]\n#private');
		const ensure = vi.spyOn(env.plugin, 'ensureUploader'); await command(env);
		expect(Notice.messages).toContain('该笔记被排除规则跳过'); expect(ensure).not.toHaveBeenCalled(); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.readBinary).not.toHaveBeenCalled(); expect(env.app.vault.process).not.toHaveBeenCalled();
	});
	it('在途切换活动文件仍只写最初笔记，复杂路径找不到不误传其他同名图', async () => {
		const env = await setup(); const file = makeFile('assets/a.png'), wrong = makeFile('elsewhere/missing.png'); env.files.push(file, wrong);
		env.contents.set(env.note, '![[assets/a.png]]\n![[missing-dir/missing.png]]'); env.contents.set(env.other, '原文');
		const entered = deferred(), release = deferred(), original = env.uploader.uploadFile.getMockImplementation()!;
		env.uploader.uploadFile.mockImplementation(async (...args) => { entered.resolve(); await release.promise; return original(...args); });
		const running = command(env); await entered.promise; env.app.workspace.getActiveFile.mockReturnValue(env.other); release.resolve(); await running;
		expect(env.contents.get(env.note)).toBe('![a](https://cos/a.png)\n![[missing-dir/missing.png]]'); expect(env.contents.get(env.other)).toBe('原文'); expect(env.uploader.uploadFile).toHaveBeenCalledTimes(1);
		expect(showBatchReport).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('无法唯一解析本地附件'));
	});
	it('无本地图片不传输不改链', async () => {
		const env = await setup(); env.contents.set(env.note, '![a](https://outside/a.png) ![[doc.pdf]]');
		await command(env); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(Notice.messages).toContain('当前笔记没有可上传的本地图片');
	});
	it('永久删除确认取消时零上传', async () => {
		const env = await setup({ deleteLocalAfterUpload: true, deleteMode: 'permanent' }); env.contents.set(env.note, '![[a.png]]');
		vi.mocked(confirmOperation).mockResolvedValueOnce(false); await command(env); expect(env.uploader.uploadFile).not.toHaveBeenCalled(); expect(env.app.vault.delete).not.toHaveBeenCalled();
	});
	it('上传/校验失败保留图片原引用与源文件，其他附件不变', async () => {
		const env = await setup({ deleteLocalAfterUpload: true }); const image = makeFile('a.png'); env.files.push(image);
		const text = '![[a.png]]\n![[doc.pdf]]'; env.contents.set(env.note, text);
		env.uploader.uploadFile.mockRejectedValueOnce(new Error('COS 校验失败 [HTTP 404]'));
		await command(env);
		expect(env.contents.get(env.note)).toBe(text); expect(env.app.vault.process).not.toHaveBeenCalled(); expect(env.app.fileManager.trashFile).not.toHaveBeenCalled();
		expect(showBatchReport).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('HTTP 404'));
	});
	it('真实上传器共享校验/去重/命名/图片处理/备份/删除链路', async () => {
		const env = await setup({ publicRead: true, deleteLocalAfterUpload: true, enableBackupBucket: true, backupBucket: 'backup-125', backupRegion: 'ap-guangzhou', backupPrefix: 'copy',
			enableCustomNaming: true, namingPattern: '{hash8}', convertToWebp: true });
		const image = makeFile('assets/a.png'); env.files.push(image); env.contents.set(env.note, '![[assets/a.png]]\n![[assets/a.png]]');
		const { TencentCosUploader } = await vi.importActual<typeof import('../src/uploader')>('../src/uploader');
		const cos = fakeCos(env.plugin.settings);
		const prepareImage = vi.fn(async (file: File) => {
			const bytes = new TextEncoder().encode('processed').buffer;
			return { bytes, md5: await md5ArrayBuffer(bytes), sourceMd5: await md5ArrayBuffer(await file.arrayBuffer()), size: bytes.byteLength,
				filename: 'a.webp', extension: 'webp', contentType: 'image/webp', transformed: true, warnings: [] };
		});
		env.plugin.uploader = new TencentCosUploader(env.plugin.settings, { request: cos.request, imagePipeline: { prepare: prepareImage } });
		await command(env);
		expect(prepareImage).toHaveBeenCalledTimes(1); expect(cos.puts()).toHaveLength(2); expect(cos.heads().length).toBeGreaterThanOrEqual(2);
		const text = env.contents.get(env.note)!; expect(text).toMatch(/https:\/\/b-125\.cos\.ap-guangzhou\.myqcloud\.com\/.*\.webp/);
		expect(env.app.fileManager.trashFile).toHaveBeenCalledExactlyOnceWith(image);
		env.app.workspace.getActiveFile.mockReturnValue(env.other); env.contents.set(env.other, '![[assets/a.png]]'); await command(env);
		expect(cos.puts()).toHaveLength(2); expect(Notice.messages.some(message => message.includes('去重 1'))).toBe(true);
	});
});
