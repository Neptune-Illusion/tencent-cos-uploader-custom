import { App, ButtonComponent, Modal, Setting } from 'obsidian';

/** 二次确认对话框；关闭（含点击遮罩 / ESC）视为取消 */
class ConfirmModal extends Modal {
	private settled = false;

	constructor(
		app: App,
		private readonly heading: string,
		private readonly message: string,
		private readonly onResult: (confirmed: boolean) => void,
	) {
		super(app);
	}

	override onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.heading });
		contentEl.createEl('p', { text: this.message });

		const buttons = contentEl.createDiv('delete-confirm-buttons');
		new ButtonComponent(buttons).setButtonText('取消').onClick(() => {
			this.settle(false);
			this.close();
		});
		new ButtonComponent(buttons)
			.setButtonText('确认执行')
			.setCta()
			.onClick(() => {
				this.settle(true);
				this.close();
			});
	}

	override onClose(): void {
		this.settle(false);
		this.contentEl.empty();
	}

	private settle(confirmed: boolean): void {
		if (this.settled) return;
		this.settled = true;
		this.onResult(confirmed);
	}
}

/** 弹出确认框并返回用户是否确认 */
export function confirmOperation(
	app: App,
	heading: string,
	message: string,
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		new ConfirmModal(app, heading, message, resolve).open();
	});
}

export interface PasswordFields { password: string; confirmation: string; oldPassword: string }

/** 专用密码弹窗：关闭只结算一次，输入值在关闭时丢弃。 */
export class MasterPasswordModal extends Modal {
	private settled = false;
	private fields: PasswordFields = { password: '', confirmation: '', oldPassword: '' };
	constructor(app: App, private readonly heading: string, private readonly mode: 'unlock' | 'set' | 'change',
		private readonly resolve: (value: PasswordFields | null) => void) { super(app); }
	override onOpen(): void {
		this.contentEl.empty();
		this.contentEl.createEl('h2', { text: this.heading });
		const add = (key: keyof PasswordFields, name: string): void => {
			new Setting(this.contentEl).setName(name).addText((input) => {
				input.inputEl.type = 'password';
				input.inputEl.autocomplete = 'off';
				input.onChange((value) => { this.fields[key] = value; });
			});
		};
		if (this.mode === 'change') add('oldPassword', '当前主密码');
		add('password', this.mode === 'unlock' ? '主密码' : '新主密码');
		if (this.mode !== 'unlock') add('confirmation', '再次输入新主密码');
		const message = this.contentEl.createEl('p');
		new Setting(this.contentEl).addButton((button) => button.setButtonText('取消').onClick(() => this.close()))
			.addButton((button) => button.setButtonText('确认').onClick(() => {
				if (!this.fields.password || (this.mode !== 'unlock' && this.fields.password !== this.fields.confirmation)) {
					message.textContent = '两次主密码必须一致且不能为空';
					return;
				}
				this.settle({ ...this.fields });
				this.close();
			}));
	}
	override onClose(): void {
		this.settle(null);
		this.fields = { password: '', confirmation: '', oldPassword: '' };
		this.contentEl.empty();
	}
	private settle(value: PasswordFields | null): void {
		if (this.settled) return;
		this.settled = true;
		this.resolve(value);
	}
}

export class UnlockSecretsModal extends MasterPasswordModal {
	constructor(app: App, reason: string, resolve: (value: PasswordFields | null) => void) {
		super(app, `解锁 COS 密钥：${reason}`, 'unlock', resolve);
	}
}

export function requestMasterPassword(app: App, mode: 'unlock' | 'set' | 'change', reason: string): Promise<PasswordFields | null> {
	return new Promise((resolve) => {
		if (mode === 'unlock') new UnlockSecretsModal(app, reason, resolve).open();
		else new MasterPasswordModal(app, reason, mode, resolve).open();
	});
}

export type BatchPreviewChoice = 'start' | 'preview' | 'cancel';
/** ESC/遮罩统一取消，只有明确“开始执行”才运行。 */
export class BatchPreviewModal extends Modal {
	private settled = false;
	constructor(app: App, private readonly text: string, private readonly resolve: (choice: BatchPreviewChoice) => void) { super(app); }
	override onOpen(): void {
		this.contentEl.createEl('h2', { text: '批量预演（只读）' });
		this.contentEl.createEl('p', { text: this.text });
		for (const [label, choice] of [['取消', 'cancel'], ['仅预演', 'preview'], ['开始执行', 'start']] as const) {
			new ButtonComponent(this.contentEl).setButtonText(label).onClick(() => { this.settle(choice); this.close(); });
		}
	}
	private settle(choice: BatchPreviewChoice): void { if (!this.settled) { this.settled = true; this.resolve(choice); } }
	override onClose(): void { this.settle('cancel'); this.contentEl.empty(); }
}
export function previewBatch(app: App, text: string): Promise<BatchPreviewChoice> {
	return new Promise(resolve => new BatchPreviewModal(app, text, resolve).open());
}
export class BatchProgressModal extends Modal {
	private status: HTMLElement | null = null;
	private completed = false;
	constructor(app: App, private readonly cancel: () => void, private readonly heading = '批量附件处理') { super(app); }
	override onOpen(): void {
		this.contentEl.createEl('h2', { text: this.heading });
		this.status = this.contentEl.createEl('p', { text: '正在扫描笔记…' });
		new ButtonComponent(this.contentEl).setButtonText('取消任务').onClick(() => { this.cancel(); this.update('正在取消，等待在途操作结束…'); });
	}
	update(text: string): void { if (this.status) this.status.textContent = text; }
	finish(): void { this.completed = true; this.close(); }
	override onClose(): void { if (!this.completed) this.cancel(); this.contentEl.empty(); }
}
export class BatchReportModal extends Modal {
	constructor(app: App, private readonly text: string, private readonly heading = '批量处理报告',
		private readonly help = '可选择文本手动复制；失败项保留原文，重跑可重试。') { super(app); }
	override onOpen(): void {
		this.contentEl.createEl('h2', { text: this.heading });
		const area = this.contentEl.createEl('textarea');
		area.value = this.text; area.readOnly = true; area.rows = 18;
		this.contentEl.createEl('p', { text: this.help });
		new ButtonComponent(this.contentEl).setButtonText('复制报告').onClick(async () => {
			try { await navigator.clipboard.writeText(this.text); }
			catch { area.focus(); area.select(); }
		});
	}
	override onClose(): void { this.contentEl.empty(); }
}
export function showBatchReport(app: App, text: string): void { new BatchReportModal(app, text).open(); }

/** 孤儿扫描是可选第二步；关闭仍展示已完成的链接报告。 */
class OrphanCheckModal extends Modal {
	private settled = false;
	constructor(app: App, private readonly summary: string, private readonly resolve: (enabled: boolean) => void) { super(app); }
	override onOpen(): void {
		this.contentEl.createEl('h2', { text: 'COS 链接检查已完成' });
		this.contentEl.createEl('p', { text: this.summary });
		this.contentEl.createEl('p', { text: '可选：完整分页列举当前桶与前缀，报告未被引用的对象，需要 ListBucket/ListObjects 权限，可能需要解锁密钥。全程只读，不删除任何对象。' });
		for (const [label, enabled] of [['仅查看链接报告', false], ['检测孤儿对象', true]] as const) {
			new ButtonComponent(this.contentEl).setButtonText(label).onClick(() => { this.settle(enabled); this.close(); });
		}
	}
	private settle(enabled: boolean): void { if (!this.settled) { this.settled = true; this.resolve(enabled); } }
	override onClose(): void { this.settle(false); this.contentEl.empty(); }
}
export function requestOrphanCheck(app: App, summary: string): Promise<boolean> {
	return new Promise(resolve => new OrphanCheckModal(app, summary, resolve).open());
}
export function showLinkCheckReport(app: App, text: string): void {
	new BatchReportModal(app, text, 'COS 链接体检报告（只读）', '可选择文本手动复制。HTTP 206 仅表示范围可达；本命令不会修改笔记或 COS 对象。').open();
}
