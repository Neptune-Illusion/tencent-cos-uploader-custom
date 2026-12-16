import type { NoteContext } from './types';
import { hasControlCharacters, stripControlCharacters, stripExtension } from './utils';

export const DEFAULT_NAMING_PATTERN = '{notename}-{timestamp}-{counter}';
export function sanitizeObjectPath(value: string): string {
	return value.replace(/\\/g, '/').split('/').map((part) =>
		stripControlCharacters(part).replace(/[<>:"|?*]/g, '').replace(/\.{2,}/g, '').replace(/[ .]+$/g, ''),
	).filter((part) => part && part !== '.' && part !== '..').join('/');
}

export interface NamingInput {
	filename: string; extension: string; note: NoteContext; md5: string; counter: number;
	now?: Date; random?: () => number;
}
export function renderNamingPattern(pattern: string, input: NamingInput): string {
	const { filename, extension, note, md5, counter, now = new Date(), random = Math.random } = input;
	const pad = (value: number): string => String(value).padStart(2, '0');
	const year = String(now.getFullYear()), month = pad(now.getMonth() + 1), day = pad(now.getDate());
	const timestamp = `${year}-${month}${day}-${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
	const folder = note.folderPath ?? note.notePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
	const variables = new Map<string, string>([
		['year', year], ['month', month], ['mon', month], ['day', day], ['timestamp', timestamp],
		['notename', note.noteName.replace(/\s+/g, '') || 'attachment'], ['counter', String(counter)],
		['random', random().toString(36).slice(2, 10)], ['filename', filename.replace(/\s+/g, '-')],
		['basename', stripExtension(filename).replace(/\s+/g, '-')], ['ext', extension ? `.${extension}` : ''],
		['folder', folder], ['vault', note.vaultName ?? ''], ['hash', md5], ['hash8', md5.slice(0, 8)],
	]);
	const render = (value: string): string => value.replace(/\{([a-z0-9]+)\}/gi, (placeholder, name: string) => variables.get(name.toLowerCase()) ?? placeholder);
	let path = sanitizeObjectPath(render(pattern.trim() || DEFAULT_NAMING_PATTERN));
	if (!path) path = sanitizeObjectPath(render(DEFAULT_NAMING_PATTERN));
	if (extension && !/\.[^./]+$/.test(path.split('/').pop() ?? '')) path += `.${sanitizeObjectPath(extension)}`;
	return path;
}

export function buildObjectKey(prefix: string, relativeKey: string): string {
	const key = sanitizeObjectPath([prefix, relativeKey].filter(Boolean).join('/'));
	if (!key || new TextEncoder().encode(key).byteLength > 1024) throw new Error('COS 对象路径为空或超过 1024 字节上限');
	return key;
}

/** 输入必须是原始 key；字面 %20 会成为 %2520，中文和路径层级保留。 */
export function encodeKeyForMarkdown(key: string): string {
	const unsafe = new Set(Array.from("%()+&#?[]<>\"'`\\{}^|;=,$@"));
	return Array.from(key, (character) => {
		if (!unsafe.has(character) && !/\s/.test(character) && !hasControlCharacters(character)) return character;
		return encodeURIComponent(character).replace(/[!'()*]/g, (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`);
	}).join('');
}

export function escapeMarkdownAlt(value: string): string {
	return value.replace(/[\\[\]]/g, '\\$&');
}
