import { md5ArrayBuffer } from './hash';
import type { PreparedAsset, TencentCosSettings } from './types';
import { getMimeType } from './utils';
import { Semaphore } from './operation-control';

export const IMAGE_BUDGET = { maxPixels: 16_000_000, maxCanvasBytes: 64 * 1024 * 1024, maxEstimatedBytes: 128 * 1024 * 1024 } as const;
const processingSlot = new Semaphore(1);
class ImageBudgetError extends Error { }
function assertBudget(width: number, height: number, inputBytes: number, options: ImageOptions): void {
	const scale = Math.min(1, options.maxImageWidth > 0 ? options.maxImageWidth / width : 1, options.maxImageHeight > 0 ? options.maxImageHeight / height : 1);
	const sourcePixels = width * height, outputPixels = Math.max(1, Math.floor(width * scale)) * Math.max(1, Math.floor(height * scale));
	// 源 RGBA + 输出画布/编码工作区 + 输入及其 Blob 副本。
	if (!Number.isSafeInteger(sourcePixels) || width <= 0 || height <= 0 || sourcePixels > IMAGE_BUDGET.maxPixels || outputPixels * 4 > IMAGE_BUDGET.maxCanvasBytes || sourcePixels * 4 + outputPixels * 8 + inputBytes * 2 > IMAGE_BUDGET.maxEstimatedBytes) throw new ImageBudgetError();
}

/** 只读取容器尺寸，不解码像素；无法识别时仍在 decode 后、canvas 前复查。 */
function headerDimensions(bytes: ArrayBuffer): [number, number] | undefined {
	const view = new DataView(bytes), length = bytes.byteLength;
	const tag = (at: number, value: string) => at + value.length <= length && [...value].every((char, i) => view.getUint8(at + i) === char.charCodeAt(0));
	if (length >= 24 && view.getUint32(0) === 0x89504e47 && tag(12, 'IHDR')) return [view.getUint32(16), view.getUint32(20)];
	if (length >= 26 && tag(0, 'BM')) return [Math.abs(view.getInt32(18, true)), Math.abs(view.getInt32(22, true))];
	if (length >= 30 && tag(0, 'RIFF') && tag(8, 'WEBP')) {
		if (tag(12, 'VP8X')) return [1 + view.getUint8(24) + (view.getUint16(25, true) << 8), 1 + view.getUint8(27) + (view.getUint16(28, true) << 8)];
		if (tag(12, 'VP8 ') && tag(23, '\u009d\u0001\u002a')) return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
		if (tag(12, 'VP8L') && view.getUint8(20) === 0x2f) { const bits = view.getUint32(21, true); return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]; }
	}
	if (length >= 16 && tag(4, 'ftyp')) {
		let largest: [number, number] | undefined;
		const boxes = (start: number, end: number, depth = 0): void => {
			if (depth > 8) return;
			for (let at = start; at + 8 <= end;) {
				let size = view.getUint32(at), header = 8;
				if (size === 1) { if (at + 16 > end) return; size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12); header = 16; }
				if (size === 0) size = end - at;
				if (!Number.isSafeInteger(size) || size < header || at + size > end) return;
				const body = at + header;
				if (tag(at + 4, 'ispe') && size >= header + 12) {
					const dimensions: [number, number] = [view.getUint32(body + 4), view.getUint32(body + 8)];
					if (!largest || dimensions[0] * dimensions[1] > largest[0] * largest[1]) largest = dimensions;
				} else if (tag(at + 4, 'meta')) boxes(body + 4, at + size, depth + 1);
				else if (tag(at + 4, 'iprp') || tag(at + 4, 'ipco')) boxes(body, at + size, depth + 1);
				at += size;
			}
		};
		boxes(0, length); return largest;
	}
	if (length >= 4 && view.getUint16(0) === 0xffd8) {
		for (let at = 2; at + 4 <= length;) {
			if (view.getUint8(at++) !== 0xff) break;
			while (at < length && view.getUint8(at) === 0xff) at++;
			if (at >= length) break;
			const marker = view.getUint8(at++);
			if (marker === 0xda || marker === 0xd9) break;
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
			if (at + 2 > length) break;
			const size = view.getUint16(at);
			if (size < 2 || at + size > length) break;
			if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 7) return [view.getUint16(at + 5), view.getUint16(at + 3)];
			at += size;
		}
	}
	return undefined;
}

type ImageOptions = Pick<TencentCosSettings, 'compressImages' | 'convertToWebp' | 'imageQuality' | 'maxImageWidth' | 'maxImageHeight' | 'watermarkEnabled' | 'watermarkText' | 'watermarkOpacity' | 'watermarkPosition'>;
export interface DecodedImage { source: CanvasImageSource; width: number; height: number; close(): void }
export interface ImageBackend {
	decode: (blob: Blob) => Promise<DecodedImage>;
	canvas: (width: number, height: number) => HTMLCanvasElement;
}
const bitmapExtensions = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif']);
export function shouldProcessImage(extension: string, options: ImageOptions): boolean {
	return bitmapExtensions.has(extension.toLowerCase()) && (options.compressImages || options.convertToWebp || options.maxImageWidth > 0 || options.maxImageHeight > 0 || (options.watermarkEnabled && Boolean(options.watermarkText.trim())));
}
export function selectOutputFormat(extension: string, options: ImageOptions): { extension: string; contentType: string } {
	const ext = options.convertToWebp ? 'webp' : extension.toLowerCase();
	return { extension: ext, contentType: ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}` };
}
const browserBackend: ImageBackend = {
	async decode(blob) {
		if (typeof createImageBitmap === 'function') {
			const bitmap = await createImageBitmap(blob);
			return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
		}
		const url = URL.createObjectURL(blob);
		try {
			const img = new Image();
			await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('图片解码失败')); img.src = url; });
			return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => { img.src = ''; URL.revokeObjectURL(url); } };
		} catch (error) { URL.revokeObjectURL(url); throw error; }
	},
	canvas(width, height) { const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas; }
};

export class ImagePipeline {
	constructor(private readonly backend: ImageBackend = browserBackend) { }
	async prepare(file: File, options: ImageOptions, signal?: AbortSignal): Promise<PreparedAsset> {
		return processingSlot.run(() => this.prepareWithinBudget(file, options, signal));
	}
	private async prepareWithinBudget(file: File, options: ImageOptions, signal?: AbortSignal): Promise<PreparedAsset> {
		if (signal?.aborted) throw new Error('操作已取消');
		const original = await file.arrayBuffer();
		const sourceMd5 = await md5ArrayBuffer(original, { throwIfCancelled: () => { if (signal?.aborted) throw new Error('操作已取消'); } });
		const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase() : '';
		const asset: PreparedAsset = { bytes: original, filename: file.name, extension, contentType: file.type || getMimeType(extension), md5: sourceMd5, sourceMd5, size: original.byteLength, warnings: [] };
		if (!shouldProcessImage(extension, options)) return asset;
		let decoded: DecodedImage | undefined;
		let canvas: HTMLCanvasElement | undefined;
		try {
			if (original.byteLength * 2 > IMAGE_BUDGET.maxEstimatedBytes) throw new ImageBudgetError();
			const dimensions = headerDimensions(original);
			if (dimensions) assertBudget(...dimensions, original.byteLength, options);
			decoded = await this.backend.decode(new Blob([original], { type: asset.contentType }));
			if (!Number.isFinite(decoded.width) || !Number.isFinite(decoded.height) || decoded.width <= 0 || decoded.height <= 0) throw new Error('图片尺寸无效');
			assertBudget(decoded.width, decoded.height, original.byteLength, options);
			const scale = Math.min(1, options.maxImageWidth > 0 ? options.maxImageWidth / decoded.width : 1, options.maxImageHeight > 0 ? options.maxImageHeight / decoded.height : 1);
			const width = Math.max(1, Math.floor(decoded.width * scale)), height = Math.max(1, Math.floor(decoded.height * scale));
			canvas = this.backend.canvas(width, height);
			const context = canvas.getContext('2d');
			if (!context) throw new Error('画布不可用');
			context.drawImage(decoded.source, 0, 0, width, height);
			if (options.watermarkEnabled && options.watermarkText.trim()) {
				const text = options.watermarkText.trim(), short = Math.min(width, height);
				const fontSize = Math.min(short, Math.max(1, short * 0.04)), margin = Math.min(short * 0.02, (short - fontSize) / 2);
				context.save();
				try {
					context.font = `${fontSize}px sans-serif`;
					context.globalAlpha = options.watermarkOpacity;
					context.fillStyle = 'white'; context.shadowColor = 'black'; context.shadowBlur = Math.max(1, fontSize / 8);
					const right = options.watermarkPosition.endsWith('right'), bottom = options.watermarkPosition.startsWith('bottom');
					context.textAlign = right ? 'right' : 'left'; context.textBaseline = bottom ? 'bottom' : 'top';
					context.fillText(text, right ? Math.max(0, width - margin) : margin, bottom ? Math.max(0, height - margin) : margin, Math.max(1, width - margin * 2));
				} finally { context.restore(); }
			}
			const format = selectOutputFormat(extension, options);
			const quality = ['image/jpeg', 'image/webp'].includes(format.contentType) ? options.compressImages ? options.imageQuality / 100 : 1 : undefined;
			const blob = await new Promise<Blob>((resolve, reject) => canvas!.toBlob((value) => value ? resolve(value) : reject(new Error('图片编码失败')), format.contentType, quality));
			if (!blob.size || blob.type.toLowerCase() !== format.contentType) throw new Error('浏览器不支持目标图片格式');
			const bytes = await blob.arrayBuffer(), md5 = await md5ArrayBuffer(bytes, { throwIfCancelled: () => { if (signal?.aborted) throw new Error('操作已取消'); } });
			return { ...asset, bytes, md5, size: bytes.byteLength, extension: format.extension, contentType: format.contentType,
				filename: file.name.replace(/\.[^.]*$/, '') + `.${format.extension}`, transformed: true };
		} catch (error) {
			if (signal?.aborted) throw error;
			asset.warnings.push(error instanceof ImageBudgetError ? '图片超出像素或估算内存预算，已回退原图上传' : '图片处理失败，已回退原图上传');
			return asset;
		} finally {
			try { if (canvas) { canvas.width = 0; canvas.height = 0; } } catch { /* 继续释放解码资源。 */ }
			try { decoded?.close(); } catch { /* 资源释放不能覆盖成功结果或原图回退。 */ }
		}
	}
}
