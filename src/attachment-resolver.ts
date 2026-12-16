import { TFile, type App } from 'obsidian';
import type { TencentCosSettings } from './types';
import { hasFileExtension, isImageExtension } from './utils';

function normalizeLocalPath(value: string): string | null {
	const parts: string[] = [];
	for (const part of value.replace(/^\/+/, '').split('/')) {
		if (part === '..') { if (!parts.length) return null; parts.pop(); }
		else if (part && part !== '.') parts.push(part);
	}
	return parts.join('/');
}
function decodeLocalPath(value: string, syntax: 'wiki' | 'markdown'): string {
	const path = syntax === 'wiki' ? value : decodeURI(value);
	// 与 Obsidian 元数据中的本地 linkpath 规范化一致，百分号只解一层。
	return path.replace(/\u00a0/g, ' ').trim().normalize('NFC').split('#')[0].replace(/\\/g, '/');
}
export function localAttachmentPath(value: string, syntax: 'wiki' | 'markdown' = 'markdown'): string | null {
	try { return normalizeLocalPath(decodeLocalPath(value, syntax)); }
	catch { return null; }
}
export function resolveLocalAttachment(app: App, linkPath: string, source: TFile, syntax: 'wiki' | 'markdown' = 'markdown'): TFile | null {
	let decoded: string;
	try { decoded = decodeLocalPath(linkPath, syntax); } catch { return null; }
	const path = normalizeLocalPath(decoded);
	const parent = source.parent?.path === '/' ? '' : source.parent?.path ?? '';
	const relative = normalizeLocalPath([parent, decoded].filter(Boolean).join('/'));
	if (!path && !relative) return null;
	const resolved = app.metadataCache.getFirstLinkpathDest(decoded, source.path);
	if (resolved && (!decoded.includes('/') || resolved.path === path || resolved.path === relative)) return resolved;
	for (const candidate of [path, relative]) {
		if (!candidate) continue;
		const file = app.vault.getAbstractFileByPath(candidate);
		if (file instanceof TFile) return file;
	}
	if (!path || decoded.includes('/') || !hasFileExtension(path)) return null;
	const matches = app.vault.getFiles().filter(file => file.name === path);
	return matches.length === 1 ? matches[0] : null;
}
export function classifyAttachment(file: Pick<TFile, 'extension'>): 'image' | 'attachment' | 'note' {
	return file.extension.toLowerCase() === 'md' ? 'note' : isImageExtension(file.extension) ? 'image' : 'attachment';
}
export function isUploadableAttachment(file: Pick<TFile, 'extension'>, settings: TencentCosSettings): boolean {
	const kind = classifyAttachment(file);
	return kind === 'image' || (kind === 'attachment' && settings.enableFileUpload && settings.allowedFileExtensions.split(',').map(x => x.trim().replace(/^\./, '').toLowerCase()).includes(file.extension.toLowerCase()));
}
