import type { TFile } from 'obsidian';
import type { AttachmentLink, UploadResult } from './types';
import { escapeMarkdownAlt } from './naming';
import { hasFileExtension, isHttpUrl, isImageExtension } from './utils';

/** wiki / Markdown 的位置以原始文本为准；保护区用等长空格遮蔽。 */
export function maskProtectedText(text: string): string {
	return text.replace(/(^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[^\n]*(?:\n|$)|$(?![\s\S])))/gm, blank)
		.replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
		.replace(/(`+)([^`]|(?!\1)`)*?\1/g, blank);
}
function blank(value: string): string { return value.replace(/[^\n\r]/g, ' '); }
const WIKI_WIDTH_PATTERN = /\|(\d+)\]\]$/;
const ALT_WIDTH_PATTERN = /\*(\d+)$/;

export interface PositionedAttachmentLink extends AttachmentLink { start: number; end: number; line: number }
export interface Replacement { start: number; end: number; expectedRaw: string; text: string }
export function applyReplacements(text: string, replacements: readonly Replacement[]): string {
	let boundary = text.length;
	let result = text;
	for (const item of [...replacements].sort((a, b) => b.start - a.start)) {
		if (item.start < 0 || item.end < item.start || item.end > boundary || text.slice(item.start, item.end) !== item.expectedRaw) throw new Error('引用位置冲突，保留原文');
		result = result.slice(0, item.start) + item.text + result.slice(item.end);
		boundary = item.start;
	}
	return result;
}
const unescape = (value: string): string => value.replace(/\\([\\()[\] ])/g, '$1');

/** 平衡括号扫描，保留标题、中文、空格、别名与宽度。 */
export function extractAttachmentLinks(text: string): PositionedAttachmentLink[] {
	const source = maskProtectedText(text);
	const links: PositionedAttachmentLink[] = [];
	for (let i = 0; i < source.length; i++) {
		if (source[i] === '\\') { i++; continue; }
		const start = i;
		const image = source[i] === '!';
		const bracket = i + (image ? 1 : 0);
		if (source[bracket] !== '[') continue;
		let path = '', alt = '', end = -1;
		if (source[bracket + 1] === '[') {
			const close = source.indexOf(']]', bracket + 2);
			if (close < 0) continue;
			const inner = text.slice(bracket + 2, close);
			const pipe = inner.indexOf('|');
			path = (pipe < 0 ? inner : inner.slice(0, pipe)).trim();
			alt = pipe < 0 ? '' : inner.slice(pipe + 1).trim(); end = close + 2;
		} else {
			let j = bracket + 1, depth = 1;
			for (; j < source.length; j++) {
				if (source[j] === '\\') { j++; continue; }
				if (source[j] === '[') depth++;
				if (source[j] === ']' && --depth === 0) break;
			}
			if (source[j + 1] !== '(') continue;
			alt = unescape(text.slice(bracket + 1, j)).trim();
			let k = j + 2;
			while (/\s/.test(source[k] ?? '') && k < source.length) k++;
			const pathStart = k;
			if (source[k] === '<') {
				const close = source.indexOf('>', ++k); if (close < 0) continue;
				path = unescape(text.slice(k, close)); k = close + 1;
			} else {
				let nesting = 0;
				for (; k < source.length; k++) {
					if (source[k] === '\\') { k++; continue; }
					if (source[k] === '(') nesting++;
					else if (source[k] === ')') { if (nesting === 0) break; nesting--; }
					else if (/\s/.test(source[k]) && nesting === 0) break;
				}
				path = unescape(text.slice(pathStart, k));
			}
			while (k < source.length && /\s/.test(source[k])) k++;
			if (source[k] === '"' || source[k] === "'") {
				const quote = source[k++];
				while (k < source.length && source[k] !== quote) { if (source[k] === '\\') k++; k++; }
				k++; while (k < source.length && /\s/.test(source[k])) k++;
			}
			if (source[k] !== ')') continue;
			end = k + 1;
		}
		if (path && (isHttpUrl(path) || path.includes('/') || hasFileExtension(path))) {
			links.push({ raw: text.slice(start, end), path, alt, isImage: image, isExternal: isHttpUrl(path), start, end, line: text.slice(0, start).split('\n').length });
		}
		i = end - 1;
	}
	return links;
}

/** 读取链接中携带的图片宽度（wiki 竖线语法优先，其次 alt 的 `*宽度` 后缀） */
function extractImageWidth(link: AttachmentLink): string | undefined {
	return (
		WIKI_WIDTH_PATTERN.exec(link.raw)?.[1] ||
		ALT_WIDTH_PATTERN.exec(link.alt)?.[1] ||
		undefined
	);
}

type AttachmentFile = Pick<TFile, 'name' | 'extension'>;

/** 构造指向 COS 的远程链接，保留图片宽度 */
export function buildRemoteAttachmentLink(
	link: AttachmentLink,
	file: AttachmentFile,
	uploaded: Pick<UploadResult, 'url' | 'displayName'>,
): string {
	if (!isImageExtension(file.extension)) {
		return `[${escapeMarkdownAlt(link.alt || file.name)}](${uploaded.url})`;
	}
	const width = extractImageWidth(link);
	return `![${escapeMarkdownAlt(uploaded.displayName)}${width ? `*${width}` : ''}](${uploaded.url})`;
}

/** 构造指向本地附件的 wiki 链接，保留图片宽度 */
export function buildLocalAttachmentLink(
	link: AttachmentLink,
	file: AttachmentFile,
	linktext: string,
): string {
	if (!isImageExtension(file.extension)) {
		return `[${escapeMarkdownAlt(link.alt || file.name)}](${linktext})`;
	}
	const width = extractImageWidth(link);
	return `![[${linktext}${width ? `|${width}` : ''}]]`;
}
