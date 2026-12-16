import { describe, expect, it, vi } from 'vitest';
import { ImagePipeline, selectOutputFormat, shouldProcessImage, type ImageBackend } from '../src/image-pipeline';
import { DEFAULT_SETTINGS } from '../src/types';
import { md5ArrayBuffer } from '../src/hash';
import { bytes, settings } from './helpers/cos';

function backend(options: { outputType?: string; blob?: Blob | null; width?: number; height?: number; fail?: 'decode' | 'draw' | 'canvas' | 'encode' } = {}) {
	const order: string[] = [];
	const context = { drawImage: vi.fn(() => { order.push('draw'); if (options.fail === 'draw') throw new Error('canvas'); }), save: vi.fn(), restore: vi.fn(), fillText: vi.fn(() => order.push('watermark')), font: '', globalAlpha: 1, fillStyle: '', shadowColor: '', shadowBlur: 0, textAlign: '', textBaseline: '' };
	const close = vi.fn();
	const encode = vi.fn((callback: (blob: Blob | null) => void, type: string, _quality?: number) => {
		order.push('encode'); if (options.fail === 'encode') throw new Error('encoder');
		callback(options.blob === undefined ? new Blob(['processed'], { type: options.outputType ?? type }) : options.blob);
	});
	const implementation: ImageBackend = {
		decode: vi.fn(async () => { if (options.fail === 'decode') throw new Error('decoder'); return { source: {} as CanvasImageSource, width: options.width ?? 1000, height: options.height ?? 500, close }; }),
		canvas: vi.fn(() => ({ getContext: () => options.fail === 'canvas' ? null : context, toBlob: encode } as unknown as HTMLCanvasElement))
	};
	return { implementation, context, close, order, encode, pipeline: new ImagePipeline(implementation) };
}
const file = (extension = 'png') => new File(['original'], `image.${extension}`, { type: `image/${extension}` });

describe('处理判定与格式', () => {
	it('默认关闭、空白水印时原样返回，无解码，无重编码，MD5 绑定源文件', async () => {
		const b = backend(), result = await b.pipeline.prepare(file(), settings({ watermarkEnabled: true, watermarkText: '  ' }));
		expect(result.bytes).toEqual(bytes('original')); expect(result.md5).toBe(result.sourceMd5);
		expect(b.implementation.decode).not.toHaveBeenCalled(); expect(result.transformed).toBeUndefined();
	});
	it.each(['gif', 'svg', 'tif', 'tiff', 'pdf', 'txt'])('%s 跳过，即使所有处理开关开启', async (ext) => {
		const b = backend(), options = settings({ compressImages: true, convertToWebp: true, maxImageWidth: 10, watermarkEnabled: true, watermarkText: 'test' });
		expect(shouldProcessImage(ext, options)).toBe(false); expect((await b.pipeline.prepare(file(ext), options)).filename).toBe(`image.${ext}`); expect(b.implementation.decode).not.toHaveBeenCalled();
	});
	it.each(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif'])('%s 支持处理、选项独立生效', (ext) => {
		for (const option of [{ compressImages: true }, { convertToWebp: true }, { maxImageWidth: 1 }, { maxImageHeight: 1 }, { watermarkEnabled: true, watermarkText: 'x' }]) expect(shouldProcessImage(ext.toUpperCase(), settings(option))).toBe(true);
		expect(selectOutputFormat(ext, settings({ convertToWebp: true }))).toEqual({ extension: 'webp', contentType: 'image/webp' });
	});
	it('jpg/jpeg 标准 MIME，PNG 保留无损格式', () => {
		expect(selectOutputFormat('JPG', DEFAULT_SETTINGS)).toEqual({ extension: 'jpg', contentType: 'image/jpeg' });
		expect(selectOutputFormat('png', DEFAULT_SETTINGS).contentType).toBe('image/png');
	});
});

describe('画布、尺寸、质量、水印和回退', () => {
	it.each([
		[{ maxImageWidth: 400, maxImageHeight: 300 }, 400, 200],
		[{ maxImageWidth: 0, maxImageHeight: 100 }, 200, 100],
		[{ maxImageWidth: 2000, maxImageHeight: 2000 }, 1000, 500],
		[{ maxImageWidth: 1 }, 1, 1]
	] as const)('等比缩小、0 不限、不放大、至少 1px %j', async (config, width, height) => {
		const b = backend(); await b.pipeline.prepare(file(), settings(config));
		expect(b.implementation.canvas).toHaveBeenCalledWith(width, height); expect(b.close).toHaveBeenCalledOnce();
	});
	it.each(['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const)('%s 水印进入最终字节，只编码一次，恢复画布状态', async (position) => {
		const b = backend(); const result = await b.pipeline.prepare(file(), settings({ watermarkEnabled: true, watermarkText: ' mark ', watermarkPosition: position, watermarkOpacity: 0.4, maxImageWidth: 500, convertToWebp: true }));
		expect(b.order).toEqual(['draw', 'watermark', 'encode']); expect(b.encode).toHaveBeenCalledOnce();
		expect(b.context.globalAlpha).toBe(0.4); expect(b.context.textAlign).toBe(position.endsWith('right') ? 'right' : 'left'); expect(b.context.textBaseline).toBe(position.startsWith('bottom') ? 'bottom' : 'top');
		expect(b.context.fillText).toHaveBeenCalledWith('mark', position.endsWith('right') ? 495 : 5, position.startsWith('bottom') ? 245 : 5, 490);
		expect(b.context.restore).toHaveBeenCalledOnce(); expect(result).toMatchObject({ filename: 'image.webp', extension: 'webp', contentType: 'image/webp', transformed: true, size: 9 });
		expect(result.md5).toBe(await md5ArrayBuffer(bytes('processed'))); expect(result.sourceMd5).toBe(await md5ArrayBuffer(bytes('original')));
	});
	it.each([['jpg', true, 0.35], ['webp', true, 0.35], ['jpg', false, 1], ['png', true, undefined]] as const)('%s compress=%s 的质量参数 %s', async (ext, compress, quality) => {
		const b = backend(); await b.pipeline.prepare(file(ext), settings({ compressImages: compress, imageQuality: 35, maxImageWidth: 500 }));
		expect(b.encode.mock.calls[0][2]).toBe(quality);
	});
	it.each(['decode', 'draw', 'canvas', 'encode'] as const)('%s 异常完整回退，只产生一条告警', async (fail) => {
		const b = backend({ fail }), result = await b.pipeline.prepare(file(), settings({ convertToWebp: true }));
		expect(result).toMatchObject({ filename: 'image.png', extension: 'png', contentType: 'image/png', bytes: bytes('original'), warnings: ['图片处理失败，已回退原图上传'] });
		expect(result.md5).toBe(result.sourceMd5); if (fail !== 'decode') expect(b.close).toHaveBeenCalledOnce();
	});
	it.each([null, new Blob([], { type: 'image/webp' }), new Blob(['wrong'], { type: 'image/png' })])('编码空值/零字节/静默 PNG 均回退', async (blob) => {
		const b = backend({ blob }); expect((await b.pipeline.prepare(file(), settings({ convertToWebp: true }))).filename).toBe('image.png');
	});
	it.each(['bmp', 'avif'])('%s 浏览器不支持保留原格式则整体回退', async (ext) => {
		const b = backend({ outputType: 'image/png' }); const result = await b.pipeline.prepare(file(ext), settings({ maxImageWidth: 500 }));
		expect(result.filename).toBe(`image.${ext}`); expect(result.bytes).toEqual(bytes('original')); expect(result.warnings).toHaveLength(1);
	});
	it('无 DOM 环境回退原图，取消信号不作为图片处理失败吞掉', async () => {
		const result = await new ImagePipeline().prepare(file(), settings({ convertToWebp: true })); expect(result.warnings).toHaveLength(1);
		const abort = new AbortController(); abort.abort(); await expect(backend().pipeline.prepare(file(), settings(), abort.signal)).rejects.toThrow('取消');
	});
});

describe('B4 global image resource budget', () => {
	it('跨 ImagePipeline 实例并发三篇也只持有一个解码/画布/编码任务，退出后释放资源', async () => {
		let active = 0, peak = 0; const events: string[] = [];
		const tasks = Array.from({ length: 3 }, (_, i) => {
			const b = backend(), decode = b.implementation.decode;
			b.implementation.decode = vi.fn(async (blob: Blob) => { active++; peak = Math.max(active, peak); events.push(`decode${i}`); await new Promise(resolve => window.setTimeout(resolve, 1)); const decoded = await decode(blob); return { ...decoded, close: () => { events.push(`close${i}`); active--; decoded.close(); } }; });
			return { b, promise: b.pipeline.prepare(file(), settings({ convertToWebp: true })) };
		});
		const results = await Promise.all(tasks.map(task => task.promise));
		expect(peak).toBe(1); expect(active).toBe(0); expect(events).toEqual(['decode0', 'close0', 'decode1', 'close1', 'decode2', 'close2']);
		for (const [i, { b }] of tasks.entries()) { expect(results[i].transformed).toBe(true); expect(b.close).toHaveBeenCalledOnce(); const canvas = vi.mocked(b.implementation.canvas).mock.results[0].value as HTMLCanvasElement; expect([canvas.width, canvas.height]).toEqual([0, 0]); }
	});
	it.each([
		[12000, 10000, { compressImages: true }],
		[12000, 10000, { watermarkEnabled: true, watermarkText: 'mark' }],
		[12000, 10000, { maxImageWidth: 10 }],
		[4000, 4000, { convertToWebp: true }],
	])('源 %i×%i 超像素或估算内存预算，分配 canvas 前整体回退 %j', async (width, height, config) => {
		const b = backend({ width, height }); const result = await b.pipeline.prepare(file(), settings(config));
		expect(result).toMatchObject({ filename: 'image.png', extension: 'png', contentType: 'image/png', bytes: bytes('original') }); expect(result.md5).toBe(result.sourceMd5); expect(result.warnings).toEqual(['图片超出像素或估算内存预算，已回退原图上传']);
		expect(b.implementation.canvas).not.toHaveBeenCalled(); expect(b.close).toHaveBeenCalledOnce();
	});
	it.each(['png', 'jpg', 'webp', 'bmp', 'avif'])('%s 容器头已知超预算则不解码，连尺寸缩小也不能绕过源预算', async extension => {
		const data = new ArrayBuffer(64), view = new DataView(data);
		if (extension === 'png') { view.setUint32(0, 0x89504e47); view.setUint32(12, 0x49484452); view.setUint32(16, 12000); view.setUint32(20, 10000); }
		if (extension === 'jpg') { view.setUint16(0, 0xffd8); view.setUint16(2, 0xffc0); view.setUint16(4, 17); view.setUint8(6, 8); view.setUint16(7, 10000); view.setUint16(9, 12000); }
		if (extension === 'webp') { for (const [at, tag] of [[0, 'RIFF'], [8, 'WEBP'], [12, 'VP8X']] as const) for (const [i, char] of [...tag].entries()) view.setUint8(at + i, char.charCodeAt(0)); view.setUint8(24, 11999 & 255); view.setUint16(25, 11999 >>> 8, true); view.setUint8(27, 9999 & 255); view.setUint16(28, 9999 >>> 8, true); }
		if (extension === 'bmp') { view.setUint16(0, 0x424d); view.setInt32(18, 12000, true); view.setInt32(22, -10000, true); }
		if (extension === 'avif') {
			for (const [at, size, type] of [[0, 16, 'ftyp'], [16, 48, 'meta'], [28, 36, 'iprp'], [36, 28, 'ipco'], [44, 20, 'ispe']] as const) {
				view.setUint32(at, size); for (const [i, char] of [...type].entries()) view.setUint8(at + 4 + i, char.charCodeAt(0));
			}
			view.setUint32(8, 0x61766966); view.setUint32(56, 12000); view.setUint32(60, 10000);
		}
		const b = backend(), result = await b.pipeline.prepare(new File([data], `big.${extension}`), settings({ convertToWebp: true, maxImageWidth: 10 }));
		expect(result.bytes).toEqual(data); expect(result.warnings[0]).toContain('预算'); expect(b.implementation.decode).not.toHaveBeenCalled(); expect(b.implementation.canvas).not.toHaveBeenCalled();
	});
	it('前一个处理失败也释放全局槽，排队取消不进入 decode', async () => {
		const first = backend({ fail: 'decode' }), next = backend(), abort = new AbortController();
		const firstTask = first.pipeline.prepare(file(), settings({ convertToWebp: true }));
		const cancelled = next.pipeline.prepare(file(), settings({ convertToWebp: true }), abort.signal); abort.abort();
		await expect(cancelled).rejects.toThrow('取消'); await firstTask; expect(next.implementation.decode).not.toHaveBeenCalled();
		expect((await next.pipeline.prepare(file(), settings({ convertToWebp: true }))).transformed).toBe(true);
	});
});
