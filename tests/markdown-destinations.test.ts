// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractAttachmentLinks, scanAttachmentReferences } from '../src/attachment-links';

describe('Markdown destination normalization', () => {
	it('还原全部 ASCII 标点反斜杠转义，并保留原始替换偏移', () => {
		const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
		for (const char of punctuation) {
			const destination = `assets/pic\\${char}.png`;
			const text = `![pic](${destination})`;
			const [link] = extractAttachmentLinks(text);
			expect(link?.path, char).toBe(`assets/pic${char}.png`);
			expect(text.slice(link.destination!.start, link.destination!.end)).toBe(destination);
		}
	});
	it.each(['pic\\.png', 'pic&#46;png', 'pic&#x2E;png', 'pic&period;png'])('裸/尖括号/嵌套/引用式的 %s 都规范化为同一目的地', destination => {
		for (const text of [`![pic](assets/${destination})`, `![pic](<assets/${destination}>)`, `[![pic](assets/${destination})](https://example.com)`, `![pic][ref]\n[ref]: assets/${destination} "title"`]) {
			const scan = scanAttachmentReferences(text);
			expect(scan.complete).toBe(true); expect(scan.links[0].path).toBe('assets/pic.png');
		}
	});
	it('字符实体遵循大小写与单层解码，转义的 & 不作为实体起点', () => {
		for (const [raw, expected] of [['a&amp;b.png', 'a&b.png'], ['a&#38;#46;png', 'a&#46;png'], ['a\\&period;png', 'a&period;png'], ['a&lpar;1&rpar;.png', 'a(1).png'], ['a&sol;b.png', 'a/b.png'], ['a&quot;b.png', 'a"b.png'], ['a&copy;.png', 'a©.png']]) {
			const scan = scanAttachmentReferences(`![pic](assets/${raw})`);
			expect(scan.complete).toBe(true); expect(scan.links[0].path).toBe(`assets/${expected}`);
		}
	});
	it.each(['&unknown;', '&constructor;', '&toString;', '&notAnEntity;', '&#x110000;', '&#xD800;', '&#0;', '&#x80;', '&#46', '&#xZZ;', '&NewLine;'])('不能可靠解释的 %s 不声明扫描完整', entity => {
		for (const text of [`![pic](assets/pic${entity}png)`, `![pic][ref]\n[ref]: assets/pic${entity}png`]) expect(scanAttachmentReferences(text).complete).toBe(false);
	});
	it('wiki 保留实体与百分号字面值', () => {
		expect(extractAttachmentLinks('![[assets/pic&#46;%20.png]]')[0]).toMatchObject({ path: 'assets/pic&#46;%20.png', syntax: 'wiki' });
	});
});
