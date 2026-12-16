import type { TFile } from 'obsidian';
import type { AttachmentLink, UploadResult } from './types';
import { escapeMarkdownAlt } from './naming';
import { hasControlCharacters, hasFileExtension, isHttpUrl, isImageExtension } from './utils';

/** wiki / Markdown 的位置以原始文本为准；保护区用等长空格遮蔽。 */
export function maskProtectedText(text: string): string {
	return text.replace(/(^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[^\n]*(?:\n|$)|$(?![\s\S])))/gm, blank)
		.replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
		.replace(/(`+)([^`]|(?!\1)`)*?\1/g, blank);
}
function blank(value: string): string { return value.replace(/[^\n\r]/g, ' '); }
const WIKI_WIDTH_PATTERN = /\|(\d+)\]\]$/;
const ALT_WIDTH_PATTERN = /\*(\d+)$/;

export interface PositionedAttachmentLink extends AttachmentLink { start: number; end: number; line: number; syntax?: 'wiki' | 'markdown'; destinationComplete?: boolean; destination?: { start: number; end: number } }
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
const unescape = (value: string): string => value.replace(/\\([!-/:-@[-`{-~ ])/g, '$1');
const COMMON_ENTITIES = new Map<string, string>([['amp', '&'], ['AMP', '&'], ['lt', '<'], ['LT', '<'], ['gt', '>'], ['GT', '>'], ['quot', '"'], ['QUOT', '"'], ['apos', "'"], ['period', '.']]);

/** CommonMark 目的地只解一层转义/实体；wiki 不使用这套语义。 */
function markdownDestination(value: string): { path: string; complete: boolean } {
	let complete = true;
	const path = value.replace(/\\([\s\S])|&(?:#[^&\s;]*;?|[a-z][a-z0-9]*;)/gi, (raw: string, escaped: string | undefined) => {
		if (escaped !== undefined) return unescape(raw);
		// 不猜测畸形、超长或不带分号的数值实体。
		if (raw.startsWith('&#') && !/^&#(?:[0-9]{1,7}|x[0-9a-f]{1,6});$/i.test(raw)) { complete = false; return raw; }
		try {
			let decoded: string;
			if (raw.startsWith('&#')) {
				const hex = raw[2].toLowerCase() === 'x';
				const point = parseInt(raw.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
				if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) { complete = false; return raw; }
				decoded = String.fromCodePoint(point);
			} else {
				// 属性上下文拒绝无分号的实体前缀（如 &notAnEntity;），避免 HTML
				// 文本解析的宽松规则与 CommonMark 的完整实体名规则产生分歧。
				decoded = COMMON_ENTITIES.get(raw.slice(1, -1)) ?? new DOMParser().parseFromString(`<span data-value="${raw}"></span>`, 'text/html').body.firstElementChild?.getAttribute('data-value') ?? raw;
			}
			if (!decoded || decoded === raw || hasControlCharacters(decoded) || decoded.includes('\ufffd')) { complete = false; return raw; }
			return decoded;
		} catch { complete = false; return raw; }
	});
	return { path, complete };
}

/** 平衡括号扫描，保留标题、中文、空格、别名与宽度。 */
export function extractAttachmentLinks(text: string, protection = false): PositionedAttachmentLink[] {
	const source = maskProtectedText(text);
	const links: PositionedAttachmentLink[] = [];
	for (let i = 0; i < source.length; i++) {
		if (source[i] === '\\') { i++; continue; }
		const start = i;
		const image = source[i] === '!';
		const bracket = i + (image ? 1 : 0);
		if (source[bracket] !== '[') continue;
		let path = '', alt = '', end = -1, nested = false, destinationComplete = true;
		const syntax = source[bracket + 1] === '[' ? 'wiki' : 'markdown';
		let destination: { start: number; end: number } | undefined;
		if (source[bracket + 1] === '[') {
			const close = source.indexOf(']]', bracket + 2);
			if (close < 0) continue;
			const inner = text.slice(bracket + 2, close);
			const pipe = inner.indexOf('|');
			path = (pipe < 0 ? inner : inner.slice(0, pipe)).trim();
			const pathStart = bracket + 2 + inner.indexOf(path);
			destination = { start: pathStart, end: pathStart + path.length };
			alt = pipe < 0 ? '' : inner.slice(pipe + 1).trim(); end = close + 2;
		} else {
			let j = bracket + 1, depth = 1;
			for (; j < source.length; j++) {
				if (source[j] === '\\') { j++; continue; }
				if (source[j] === '[') depth++;
				if (source[j] === ']' && --depth === 0) break;
			}
			if (source[j + 1] !== '(') continue;
			const offset = bracket + 1;
			const children = extractAttachmentLinks(text.slice(offset, j), protection);
			nested = children.length > 0;
			for (const child of children) links.push({ ...child, start: child.start + offset, end: child.end + offset,
				destination: child.destination ? { start: child.destination.start + offset, end: child.destination.end + offset } : undefined,
				line: text.slice(0, offset + child.start).split('\n').length });
			alt = unescape(text.slice(bracket + 1, j)).trim();
			let k = j + 2;
			while (/\s/.test(source[k] ?? '') && k < source.length) k++;
			const pathStart = k;
			if (source[k] === '<') {
				const close = source.indexOf('>', ++k); if (close < 0) continue;
				path = text.slice(k, close); destination = { start: k, end: close }; k = close + 1;
			} else {
				let nesting = 0;
				for (; k < source.length; k++) {
					if (source[k] === '\\') { k++; continue; }
					if (source[k] === '(') nesting++;
					else if (source[k] === ')') { if (nesting === 0) break; nesting--; }
					else if (/\s/.test(source[k]) && nesting === 0) break;
				}
				path = text.slice(pathStart, k);
				destination = { start: pathStart, end: k };
			}
			while (k < source.length && /\s/.test(source[k])) k++;
			if (source[k] === '"' || source[k] === "'") {
				const quote = source[k++];
				while (k < source.length && source[k] !== quote) { if (source[k] === '\\') k++; k++; }
				k++; while (k < source.length && /\s/.test(source[k])) k++;
			}
			if (source[k] !== ')') continue;
			end = k + 1;
			const normalized = markdownDestination(path);
			path = normalized.path; destinationComplete = normalized.complete;
		}
		if ((!nested || protection) && path && (isHttpUrl(path) || path.includes('/') || hasFileExtension(path))) {
			links.push({ raw: text.slice(start, end), path, alt, isImage: image, isExternal: isHttpUrl(path), start, end, destination, syntax, destinationComplete, line: text.slice(0, start).split('\n').length });
		}
		i = end - 1;
	}
	return links;
}

/** 保护扫描包含外层链接和引用式定义；不能可靠理解的语法显式阻止删除/确定孤儿。 */
export function scanAttachmentReferences(text: string): { links: PositionedAttachmentLink[]; complete: boolean } {
	const links = extractAttachmentLinks(text, true);
	let remaining = maskProtectedText(text);
	for (const link of [...links].sort((a, b) => b.end - b.start - (a.end - a.start))) {
		let masked = blank(remaining.slice(link.start, link.end));
		const bracket = link.raw.startsWith('!') ? 1 : 0;
		if (link.raw[bracket + 1] !== '[') {
			// 链接文字仍可能包含 HTML 或未支持的嵌套语法，不能被外层链接遮掉。
			let end = bracket + 1, depth = 1;
			for (; end < link.raw.length; end++) {
				if (link.raw[end] === '\\') { end++; continue; }
				if (link.raw[end] === '[') depth++;
				if (link.raw[end] === ']' && --depth === 0) break;
			}
			masked = masked.slice(0, bracket + 1) + remaining.slice(link.start + bracket + 1, link.start + end) + masked.slice(end);
		}
		remaining = remaining.slice(0, link.start) + masked + remaining.slice(link.end);
	}
	const labels = new Set<string>();
	const normalize = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();
	remaining = remaining.replace(/^ {0,3}\[([^\]\n]+)\]:[ \t]*([^\n]+)$/gm, (raw: string, label: string, body: string, start: number) => {
		const synthetic = `![reference](${body.trim()})`;
		const parsed = extractAttachmentLinks(synthetic);
		if (parsed.length !== 1 || parsed[0].end !== synthetic.length) return raw;
		const path = parsed[0].path;
		labels.add(normalize(label));
		links.push({ raw, path, alt: label, isImage: false, isExternal: isHttpUrl(path), start, end: start + raw.length, syntax: 'markdown', destinationComplete: parsed[0].destinationComplete, line: text.slice(0, start).split('\n').length });
		return blank(raw);
	});
	remaining = remaining.replace(/!?\[([^\]\n]+)\](?:\[([^\]\n]*)\])?/g, (raw: string, label: string, reference: string | undefined) => labels.has(normalize(reference || label)) ? blank(raw) : raw);
	// Escaped punctuation is literal. HTML/autolinks and unhandled bracket syntax may hide references.
	remaining = remaining.replace(/\\./g, '  ');
	// 用户约定：不把 HTML 标签（<font>、<img src> 等）识别为图片引用；只识别 wiki 嵌入与 Markdown 图片/链接语法。
	remaining = remaining.replace(/<\/?[a-z][^>\n]*>/gi, blank);
	return { links, complete: links.every(link => link.destinationComplete !== false) && !/\[/.test(remaining) };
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
	assertLocalAttachmentPath(file, linktext);
	if (!isImageExtension(file.extension)) {
		return `[${escapeMarkdownAlt(link.alt || file.name)}](${encodeLocalLinktext(linktext)})`;
	}
	const width = extractImageWidth(link);
	return `![[${linktext}${width ? `|${width}` : ''}]]`;
}

/** wiki 无法对路径中的分隔符做 URL 解码，必须在创建文件前拒绝。 */
export function assertLocalAttachmentPath(file: Pick<AttachmentFile, 'extension'>, path: string): void {
	if (hasControlCharacters(path) || /[#:]/.test(path) || path.trim() !== path || (isImageExtension(file.extension) && /[[\]|^\\]/.test(path))) throw new Error('附件路径无法安全表示为本地链接');
	// 同时检查非法 Unicode，避免非图片在创建后才因 URI 编码失败。
	encodeLocalLinktext(path);
}

function encodeLocalLinktext(value: string): string {
	// Obsidian 的 Markdown 元数据按 decodeURI 还原；保留 URL 保留字符，
	// & 用实体保护，避免文件名中的 &period; 等被再次解释。
	return encodeURI(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`).replace(/&/g, '&amp;');
}
