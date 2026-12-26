/**
 * `obsidian` 运行时的最小 mock：只实现被插件源码在 import 阶段或被测路径用到的部分。
 */
import { vi } from 'vitest';

export const Platform = { isDesktop: true, isMobile: false };

/** 最小 DOM 节点模拟：支持 Obsidian 的 createEl/createDiv/createSpan 与 class 操作 */
export class FakeElement {
	tagName: string;
	className = '';
	textContent = '';
	children: FakeElement[] = [];
	attrs: Record<string, string> = {};
	parent: FakeElement | null = null;
	private classes = new Set<string>();
	private listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
	classList: { add: (...names: string[]) => void; remove: (...names: string[]) => void; contains: (name: string) => boolean; toggle: (name: string, force?: boolean) => void };

	constructor(
		tag = 'div',
		options?: string | { cls?: string; text?: string; attr?: Record<string, string> },
	) {
		this.tagName = tag.toUpperCase();
		const opts = typeof options === 'string' ? { cls: options } : options;
		if (opts?.cls) this.addClass(...opts.cls.split(/\s+/));
		if (opts?.text !== undefined) this.textContent = opts.text;
		if (opts?.attr) this.attrs = { ...opts.attr };
		this.classList = {
			add: (...names) => this.addClass(...names),
			remove: (...names) => {
				for (const name of names) this.classes.delete(name);
				this.syncClassName();
			},
			contains: (name) => this.classes.has(name),
			toggle: (name, force) => {
				const next = force === undefined ? !this.classes.has(name) : force;
				if (next) this.classes.add(name); else this.classes.delete(name);
				this.syncClassName();
			},
		};
	}

	private syncClassName(): void {
		this.className = [...this.classes].join(' ');
	}

	addClass(...names: string[]): this {
		for (const name of names) {
			for (const part of name.split(/\s+/)) if (part) this.classes.add(part);
		}
		this.syncClassName();
		return this;
	}

	removeClass(...names: string[]): this {
		for (const name of names) for (const part of name.split(/\s+/)) if (part) this.classes.delete(part);
		this.syncClassName();
		return this;
	}

	toggleClass(name: string, force?: boolean): this {
		const next = force === undefined ? !this.classes.has(name) : force;
		if (next) this.classes.add(name); else this.classes.delete(name);
		this.syncClassName();
		return this;
	}

	hasClass(name: string): boolean {
		return this.classes.has(name);
	}

	addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	removeAttribute(name: string): void {
		delete this.attrs[name];
	}

	hasAttribute(name: string): boolean {
		return name in this.attrs;
	}

	dispatchEvent(event: Record<string, unknown>): boolean {
		const type = typeof event.type === 'string' ? event.type : '';
		const payload = {
			target: this,
			currentTarget: this,
			defaultPrevented: false,
			preventDefault(this: { defaultPrevented: boolean }) { this.defaultPrevented = true; },
			stopPropagation() { /* noop */ },
			...event,
		};
		payload.preventDefault = Object.prototype.hasOwnProperty.call(event, 'preventDefault')
			? (event.preventDefault as () => void)
			: () => { payload.defaultPrevented = true; };
		for (const listener of this.listeners.get(type) ?? []) listener(payload);
		return !payload.defaultPrevented;
	}

	click(): void {
		this.dispatchEvent({ type: 'click' });
	}

	focus(): void { /* noop for tests */ }

	createEl(tag: string, options?: string | { cls?: string; text?: string; attr?: Record<string, string> }): FakeElement {
		const el = new FakeElement(tag, options);
		el.parent = this;
		this.children.push(el);
		return el;
	}

	createDiv(options?: string | { cls?: string; text?: string; attr?: Record<string, string> }): FakeElement {
		return this.createEl('div', options);
	}

	createSpan(options?: string | { cls?: string; text?: string; attr?: Record<string, string> }): FakeElement {
		return this.createEl('span', options);
	}

	appendChild(child: FakeElement): FakeElement {
		child.parent = this;
		this.children.push(child);
		return child;
	}

	empty(): void {
		this.children = [];
		this.textContent = '';
	}

	setAttribute(name: string, value: string): void {
		this.attrs[name] = value;
	}

	setAttr(name: string, value: string): void {
		this.attrs[name] = value;
	}

	setText(text: string): this {
		this.textContent = text;
		return this;
	}

	/** 深度优先收集所有后代（含自身） */
	findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
		const found: FakeElement[] = predicate(this) ? [this] : [];
		for (const child of this.children) found.push(...child.findAll(predicate));
		return found;
	}
}

/** 记录所有 Notice 文本，便于断言 */
export class Notice {
	static messages: string[] = [];
	static reset(): void {
		Notice.messages = [];
	}
	constructor(public readonly message: string) {
		Notice.messages.push(message);
	}
}

export class TFile {
	path = '';
	name = '';
	basename = '';
	extension = '';
	parent: { path: string } | null = null;
}

export class MarkdownView { }

export interface RequestUrlResponse {
	status: number;
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
	json: unknown;
	text: string;
}

export type RequestUrlResponsePromise = Promise<RequestUrlResponse>;

export const requestUrl = vi.fn<(req?: unknown) => RequestUrlResponsePromise>();

export const debounce = <T extends unknown[]>(
	callback: (...args: T) => unknown,
) => callback;

export class Plugin {
	constructor(
		public app: unknown,
		public manifest: unknown,
	) { }
	registerEvent = vi.fn();
	registerDomEvent = vi.fn();
	registerMarkdownPostProcessor = vi.fn();
	addCommand = vi.fn();
	addSettingTab = vi.fn();
	loadData = vi.fn(() => Promise.resolve(null));
	saveData = vi.fn(() => Promise.resolve());
}

export class PluginSettingTab {
	containerEl = new FakeElement('div', { cls: 'vertical-tab-content' });
	constructor(
		public app: unknown,
		public plugin: unknown,
	) { }
}

type Callback<T> = (value: T) => unknown;

export class FakeTextComponent {
	inputEl = { type: 'text', autocomplete: '' };
	placeholder = '';
	value = '';
	changeHandler: Callback<string> | null = null;
	setPlaceholder(placeholder: string): this {
		this.placeholder = placeholder;
		return this;
	}
	setValue(value: string): this {
		this.value = value;
		return this;
	}
	onChange(handler: Callback<string>): this {
		this.changeHandler = handler;
		return this;
	}
}

export class FakeToggleComponent {
	value = false;
	changeHandler: Callback<boolean> | null = null;
	setValue(value: boolean): this {
		this.value = value;
		return this;
	}
	onChange(handler: Callback<boolean>): this {
		this.changeHandler = handler;
		return this;
	}
}

export class FakeDropdownComponent {
	options = new Map<string, string>();
	value = '';
	changeHandler: Callback<string> | null = null;
	addOption(value: string, label: string): this {
		this.options.set(value, label);
		return this;
	}
	setValue(value: string): this {
		this.value = value;
		return this;
	}
	onChange(handler: Callback<string>): this {
		this.changeHandler = handler;
		return this;
	}
}

export class FakeButtonComponent {
	text = '';
	disabled = false;
	cta = false;
	clickHandler: (() => unknown) | null = null;
	setButtonText(text: string): this {
		this.text = text;
		return this;
	}
	setCta(): this {
		this.cta = true;
		return this;
	}
	setDisabled(disabled: boolean): this {
		this.disabled = disabled;
		return this;
	}
	onClick(handler: () => unknown): this {
		this.clickHandler = handler;
		return this;
	}
}

/** 记录每个 Setting 及其子组件，便于在测试中驱动 onChange / onClick */
export class Setting {
	static instances: Setting[] = [];
	name = '';
	desc = '';
	text: FakeTextComponent | null = null;
	textArea: FakeTextComponent | null = null;
	toggle: FakeToggleComponent | null = null;
	dropdown: FakeDropdownComponent | null = null;
	button: FakeButtonComponent | null = null;
	settingEl = new FakeElement('div', { cls: 'setting-item' });
	heading = false;

	constructor(public readonly containerEl: unknown) {
		Setting.instances.push(this);
	}
	setName(name: string): this {
		this.name = name;
		return this;
	}
	setHeading(): this { this.heading = true; return this; }
	setClass(cls: string): this { this.settingEl.addClass(cls); return this; }
	setDesc(desc: string): this {
		this.desc = desc;
		return this;
	}
	addText(build: Callback<FakeTextComponent>): this {
		this.text = new FakeTextComponent();
		build(this.text);
		return this;
	}
	addTextArea(build: Callback<FakeTextComponent>): this {
		this.textArea = new FakeTextComponent();
		build(this.textArea);
		return this;
	}
	addToggle(build: Callback<FakeToggleComponent>): this {
		this.toggle = new FakeToggleComponent();
		build(this.toggle);
		return this;
	}
	addDropdown(build: Callback<FakeDropdownComponent>): this {
		this.dropdown = new FakeDropdownComponent();
		build(this.dropdown);
		return this;
	}
	addButton(build: Callback<FakeButtonComponent>): this {
		this.button = new FakeButtonComponent();
		build(this.button);
		return this;
	}
}

export class ButtonComponent {
	static instances: ButtonComponent[] = [];
	text = '';
	cta = false;
	clickHandler: (() => unknown) | null = null;
	constructor(public readonly containerEl: unknown) {
		ButtonComponent.instances.push(this);
	}
	setButtonText(text: string): this {
		this.text = text;
		return this;
	}
	setCta(): this {
		this.cta = true;
		return this;
	}
	onClick(handler: () => void): this {
		this.clickHandler = handler;
		return this;
	}
}

export class Modal {
	static lastInstance: Modal | null = null;
	modalEl = new FakeElement('div', { cls: 'modal' });
	private readonly contentRoot = new FakeElement('div');
	contentEl = {
		empty: vi.fn(),
		createEl: vi.fn((tag: string, options?: string | { cls?: string; text?: string; attr?: Record<string, string> }) => this.contentRoot.createEl(tag, options)),
		createDiv: vi.fn((options?: string | { cls?: string; text?: string; attr?: Record<string, string> }) => this.contentRoot.createDiv(options)),
	};
	constructor(public app: unknown) { }
	open(): void {
		Modal.lastInstance = this;
		(this as unknown as { onOpen(): void }).onOpen();
	}
	close(): void {
		(this as unknown as { onClose(): void }).onClose();
	}
}

// YAML subset sufficient for frontmatter fixtures; invalid fixtures explicitly throw.
export function parseYaml(text: string): unknown {
	const result: Record<string, unknown> = {};
	for (const line of text.split('\n')) {
		const match = /^([\w-]+):\s*(.*)$/.exec(line);
		if (!match) {
			const item = /^\s+-\s+(.+)$/.exec(line);
			if (item && Array.isArray(result.tags)) (result.tags as string[]).push(item[1]);
			else if (line.trim()) throw new Error('invalid YAML');
			continue;
		}
		const value = match[2];
		if (value.startsWith('[')) { if (!value.endsWith(']')) throw new Error('invalid YAML'); result[match[1]] = value.slice(1, -1).split(',').map(x => x.trim().replace(/^['"]|['"]$/g, '')); }
		else result[match[1]] = value ? value.replace(/^['"]|['"]$/g, '') : [];
	}
	return result;
}
