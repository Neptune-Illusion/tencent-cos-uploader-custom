import { describe, expect, it } from 'vitest';
import { buildObjectKey, encodeKeyForMarkdown, renderNamingPattern, sanitizeObjectPath } from '../src/naming';

const input = {
	filename: 'a file.png', extension: 'png', note: { noteName: 'My Note', notePath: '目录/嵌套/n.md', vaultName: '库' },
	md5: '0123456789abcdef0123456789abcdef', counter: 1, now: new Date(2026, 9, 7, 8, 5, 3), random: () => 0.5
};
describe('FR-05 naming', () => {
	it('全部旧变量、数字变量、未知及原型属性不递归', () => {
		expect(renderNamingPattern('{year}/{month}-{mon}-{day}/{notename}-{counter}-{basename}{ext}', input)).toBe('2026/10-10-07/MyNote-1-a-file.png');
		expect(renderNamingPattern('{timestamp}/{filename}/{random}/{constructor}-{unknown}', input)).toBe('2026-1007-080503/a-file.png/i/{constructor}-{unknown}.png');
		expect(renderNamingPattern('{folder}/{vault}/{hash}/{hash8}', input)).toBe(`目录/嵌套/库/${input.md5}/01234567.png`);
		expect(renderNamingPattern('{folder}/{filename}', { ...input, note: { ...input.note, notePath: 'n.md', folderPath: '' } })).toBe('a-file.png');
		expect(renderNamingPattern('{vault}', { ...input, note: { ...input.note, vaultName: '{hash}' } })).toBe('{hash}.png');
	});
	it('点段丢弃、连续点与非法字符净化、prefix 同样净化、默认回退', () => {
		expect(sanitizeObjectPath('///a\\../b/./c<>:"|?*\u0000\u0080 /d..e.../')).toBe('a/b/c/de');
		expect(buildObjectKey('../prefix<>//', '/a//b.png')).toBe('prefix/a/b.png');
		for (const pattern of ['', '  ', '../..', '<>:"|?*']) expect(renderNamingPattern(pattern, input)).toBe('MyNote-2026-1007-080503-1.png');
		expect(renderNamingPattern('../..', { ...input, note: { ...input.note, noteName: '' } })).toContain('attachment-');
	});
	it('UTF-8 长度限制、中文保留、百分号/括号编码，无 query 二次编码', () => {
		expect(() => buildObjectKey('', '中'.repeat(342))).toThrow('1024');
		expect(encodeKeyForMarkdown('中/a (b)%20[#?].png')).toBe('中/a%20%28b%29%2520%5B%23%3F%5D.png');
		expect(encodeKeyForMarkdown('MoE+知识图谱-x&y=1;z,w$q@r.png')).toBe('MoE%2B知识图谱-x%26y%3D1%3Bz%2Cw%24q%40r.png');
	});
});
