import { parseYaml, type App, type TFile } from 'obsidian';
import { maskProtectedText } from './attachment-links';
import type { TencentCosSettings } from './types';

const normalize = (path: string): string => path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
function matchSegments(rule: string[], path: string[], r = 0, p = 0): boolean {
	if (r === rule.length) return p === path.length;
	if (rule[r] === '**') return matchSegments(rule, path, r + 1, p) || p < path.length && matchSegments(rule, path, r, p + 1);
	const pattern = rule[r].split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
	return p < path.length && new RegExp(`^${pattern}$`).test(path[p]) && matchSegments(rule, path, r + 1, p + 1);
}
export function compileFolderRules(value: string): (path: string) => string[] {
	const rules = value.split('\n').map(normalize).filter(Boolean);
	return path => {
		const parts = normalize(path).split('/');
		return rules.filter(rule => {
			for (let n = 1; n <= parts.length; n++) {
				if (n === parts.length && !rule.includes('*')) continue;
				if (matchSegments(rule.split('/'), parts.slice(0, n))) return true;
			}
			return false;
		});
	};
}
export function normalizeExcludedTags(value: string): string[] {
	return [...new Set(value.split(/[,\n]/).map(x => x.trim().replace(/^#+/, '').toLowerCase()).filter(Boolean))];
}
function tagValues(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(tagValues);
	return typeof value === 'string' ? value.split(/[,\s]+/).map(x => x.replace(/^#/, '').toLowerCase()).filter(Boolean) : [];
}
export function getNoteTags(app: App, note: TFile, text?: string): string[] {
	if (text === undefined) {
		const cache = app.metadataCache.getFileCache(note);
		if (!cache) throw new Error('标签缓存尚未就绪');
		return [...tagValues(cache.frontmatter?.tags), ...(cache.tags ?? []).flatMap(x => tagValues(x.tag))];
	}
	let body = text;
	const tags: string[] = [];
	if (/^---\r?\n/.test(body)) {
		const frontmatter = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/.exec(body);
		if (!frontmatter) throw new Error('无法解析 frontmatter，保留本地附件');
		try { tags.push(...tagValues((parseYaml(frontmatter[1]) as { tags?: unknown } | null)?.tags)); }
		catch { throw new Error('无法解析 frontmatter，保留本地附件'); }
		body = body.slice(frontmatter[0].length);
	}
	for (const match of maskProtectedText(body).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]+)/gu)) tags.push(match[1].toLowerCase());
	return tags;
}
export function shouldExcludeNote(app: App, note: TFile, settings: TencentCosSettings, text?: string): { excluded: boolean; reasons: string[] } {
	const reasons = compileFolderRules(settings.excludedFolders)(note.path).map(x => `文件夹：${x}`);
	const rules = normalizeExcludedTags(settings.excludedTags);
	if (rules.length) {
		try {
			const tags = getNoteTags(app, note, text);
			for (const rule of rules) if (tags.some(tag => tag === rule || tag.startsWith(`${rule}/`))) reasons.push(`标签：${rule}`);
		} catch { reasons.push('无法确认标签，保留本地附件'); }
	}
	return { excluded: reasons.length > 0, reasons };
}
