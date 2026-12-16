import { md5ArrayBuffer } from './hash';
import type { PreparedAsset, TencentCosSettings } from './types';
import { getMimeType } from './utils';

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
			return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
		} catch (error) { URL.revokeObjectURL(url); throw error; }
	},
	canvas(width, height) { const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas; }
};

export class ImagePipeline {
	constructor(private readonly backend: ImageBackend = browserBackend) { }
	async prepare(file: File, options: ImageOptions, signal?: AbortSignal): Promise<PreparedAsset> {
		const original = await file.arrayBuffer();
		const sourceMd5 = await md5ArrayBuffer(original, { throwIfCancelled: () => { if (signal?.aborted) throw new Error('操作已取消'); } });
		const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase() : '';
		const asset: PreparedAsset = { bytes: original, filename: file.name, extension, contentType: file.type || getMimeType(extension), md5: sourceMd5, sourceMd5, size: original.byteLength, warnings: [] };
		if (!shouldProcessImage(extension, options)) return asset;
		let decoded: DecodedImage | undefined;
		try {
			decoded = await this.backend.decode(new Blob([original], { type: asset.contentType }));
			if (!Number.isFinite(decoded.width) || !Number.isFinite(decoded.height) || decoded.width <= 0 || decoded.height <= 0) throw new Error('图片尺寸无效');
			const scale = Math.min(1, options.maxImageWidth > 0 ? options.maxImageWidth / decoded.width : 1, options.maxImageHeight > 0 ? options.maxImageHeight / decoded.height : 1);
			const width = Math.max(1, Math.floor(decoded.width * scale)), height = Math.max(1, Math.floor(decoded.height * scale));
			const canvas = this.backend.canvas(width, height), context = canvas.getContext('2d');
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
			const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('图片编码失败')), format.contentType, quality));
			if (!blob.size || blob.type.toLowerCase() !== format.contentType) throw new Error('浏览器不支持目标图片格式');
			const bytes = await blob.arrayBuffer(), md5 = await md5ArrayBuffer(bytes, { throwIfCancelled: () => { if (signal?.aborted) throw new Error('操作已取消'); } });
			return { ...asset, bytes, md5, size: bytes.byteLength, extension: format.extension, contentType: format.contentType,
				filename: file.name.replace(/\.[^.]*$/, '') + `.${format.extension}`, transformed: true };
		} catch (error) {
			if (signal?.aborted) throw error;
			asset.warnings.push('图片处理失败，已回退原图上传');
			return asset;
		} finally { try { decoded?.close(); } catch { /* 资源释放不能覆盖成功结果或原图回退。 */ } }
	}
}
