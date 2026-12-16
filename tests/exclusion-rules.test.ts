import { describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { compileFolderRules, normalizeExcludedTags, shouldExcludeNote, getNoteTags } from '../src/exclusion-rules';
import { syncEnv } from './helpers/sync';

describe('FR-07 folder segment rules', () => {
	it.each([
		['Archive', 'Archive/a.md', true], ['Archive', 'Archive/sub/a.md', true], ['Archive', 'Archives/a.md', false],
		['Archive', 'archive/a.md', false], ['Templates/*', 'Templates/a.md', true], ['Templates/*', 'Templates/sub/a.md', true],
		['**/draft', 'draft/a.md', true], ['**/draft', 'a/b/draft/a.md', true], ['**/draft', 'drafts/a.md', false],
		['A\\B', 'A/B/n.md', true], ['A[1]', 'A[1]/n.md', true], ['A[1]', 'A1/n.md', false],
		['A?', 'Ab/n.md', false], ['A?', 'A?/n.md', true], ['**/draft', 'a/draft.md', false],
	])('%s against %s → %s', (rule, path, expected) => expect(compileFolderRules(rule)(path).length > 0).toBe(expected));
	it('去空行和首尾分隔符，规则彼此独立', () => expect(compileFolderRules(' \n /Archive/ \nX ' )('Archive/a.md')).toEqual(['Archive']));
});
describe('FR-07 tags and uncertainty', () => {
	it('规范化逗号/换行/#/大小写并去重', () => expect(normalizeExcludedTags('#Project, project\nPRIVATE')).toEqual(['project', 'private']));
	it.each([
		['#PROJECT/foo', true], ['#projectx', false], ['`#project`', false], ['<!-- #project -->', false],
		['```md\n#project\n```', false], ['---\ntags: ["Other", "Project/foo"]\n---\nbody', true],
		['---\ntags: Project\n---\nbody', true], ['---\ntags:\n  - Project/foo\n---\nbody', true],
		['---\ntags: [broken\n---\nbody', true], ['---\ntags: Project\nbody', true],
	])('当前文本 %s', (text, excluded) => {
		const env = syncEnv({ excludedTags: 'project' });
		expect(shouldExcludeNote(env.app as unknown as App, env.note, env.plugin.settings, text).excluded).toBe(excluded);
	});
	it('同步检查缓存；有当前文本时覆盖过期缓存', () => {
		const env = syncEnv({ excludedTags: 'project' });
		env.app.metadataCache.getFileCache.mockReturnValue({ frontmatter: { tags: ['Project'] }, tags: [] } as never);
		expect(shouldExcludeNote(env.app as unknown as App, env.note, env.plugin.settings).excluded).toBe(true);
		expect(shouldExcludeNote(env.app as unknown as App, env.note, env.plugin.settings, '#other').excluded).toBe(false);
	});
	it('缓存缺失保守跳过；未设置标签规则则不依赖缓存', () => {
		const env = syncEnv({ excludedTags: 'project' });
		expect(() => getNoteTags(env.app as unknown as App, env.note)).toThrow('缓存');
		expect(shouldExcludeNote(env.app as unknown as App, env.note, env.plugin.settings).excluded).toBe(true);
		expect(shouldExcludeNote(env.app as unknown as App, env.note, { ...env.plugin.settings, excludedTags: '' }).excluded).toBe(false);
	});
});
