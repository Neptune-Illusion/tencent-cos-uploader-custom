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
