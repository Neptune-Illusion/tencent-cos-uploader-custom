import { vi } from 'vitest';
import type { EditorPosition } from 'obsidian';
import { MarkdownView } from '../mocks/obsidian';
import type { Env } from './env';
import type { TFile } from 'obsidian';

export function editableView(env: Env, note: TFile, initial = '', selected?: { start: number; end: number }) {
	let text = initial;
	let range = selected ?? { start: initial.length, end: initial.length };
	const offsetToPos = (offset: number): EditorPosition => { const lines = text.slice(0, offset).split('\n'); return { line: lines.length - 1, ch: lines.at(-1)!.length }; };
	const posToOffset = (pos: EditorPosition): number => text.split('\n').slice(0, pos.line).reduce((n, x) => n + x.length + 1, 0) + pos.ch;
	const editor = {
		getValue: vi.fn(() => text), setValue: (value: string) => { text = value; },
		getSelection: vi.fn(() => text.slice(range.start, range.end)),
		getCursor: vi.fn((which?: string) => offsetToPos(which === 'from' ? range.start : range.end)), offsetToPos, posToOffset,
		setSelection: (start: number, end: number) => { range = { start, end }; },
		replaceRange: vi.fn(), replaceSelection: vi.fn(),
		transaction: vi.fn((transaction: { changes?: Array<{ from: EditorPosition; to?: EditorPosition; text: string }> }) => {
			for (const change of [...(transaction.changes ?? [])].sort((a, b) => posToOffset(b.from) - posToOffset(a.from))) {
				const start = posToOffset(change.from), end = change.to ? posToOffset(change.to) : start;
				text = text.slice(0, start) + change.text + text.slice(end);
			}
		}),
	};
	const view = Object.assign(new MarkdownView(), { editor, file: note, save: vi.fn(async () => { env.contents.set(note, text); }) });
	env.contents.set(note, text);
	env.app.workspace.getLeavesOfType.mockReturnValue([{ view }]);
	return { editor, view };
}
