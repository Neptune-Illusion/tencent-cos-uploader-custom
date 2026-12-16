import { App, ButtonComponent, Modal, Setting } from 'obsidian';

/** 统一为弹窗加上插件样式类，便于 styles.css 控制宽度、间距与按钮比例。 */
function decorateModal(modal: Modal, extraClass?: string): void {
	modal.modalEl?.addClass?.('cos-modal');
	if (extraClass) modal.modalEl?.addClass?.(extraClass);
}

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
		decorateModal(this);
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.heading });
		contentEl.createEl('p', { text: this.message });

		const buttons = contentEl.createDiv('cos-modal-actions');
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

const PASSWORD_HINTS: Record<'unlock' | 'set' | 'change', string> = {
	unlock: '密钥仅在本会话内解锁，锁定或关闭 Obsidian 后需要重新输入。',
	set: '主密码用于在本机加密保存 SecretKey；请妥善保管，忘记后无法恢复密文。',
	change: '输入当前主密码并设置新的主密码；修改后需要重新解锁会话密钥。',
};

/** 专用密码弹窗：关闭只结算一次，输入值在关闭时丢弃。 */
export class MasterPasswordModal extends Modal {
	private settled = false;
	private fields: PasswordFields = { password: '', confirmation: '', oldPassword: '' };
	constructor(app: App, private readonly heading: string, private readonly mode: 'unlock' | 'set' | 'change',
		private readonly resolve: (value: PasswordFields | null) => void) { super(app); }
	override onOpen(): void {
		decorateModal(this);
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.heading });
		contentEl.createEl('p', { cls: 'cos-modal-lead', text: PASSWORD_HINTS[this.mode] });

		let errorEl: HTMLElement | null = null;
		const submit = (): void => {
			if (!this.fields.password || (this.mode !== 'unlock' && this.fields.password !== this.fields.confirmation)) {
				if (errorEl) errorEl.textContent = '两次主密码必须一致且不能为空';
				return;
			}
			this.settle({ ...this.fields });
			this.close();
		};

		const inputs: HTMLInputElement[] = [];
		const add = (key: keyof PasswordFields, name: string): void => {
			new Setting(contentEl).setName(name).addText((input) => {
				input.inputEl.type = 'password';
				input.inputEl.autocomplete = 'off';
				if (inputs.length === 0) inputs.push(input.inputEl);
				input.onChange((value) => { this.fields[key] = value; });
				input.inputEl.addEventListener?.('keydown', (event: KeyboardEvent) => {
					if (event.key === 'Enter') {
						event.preventDefault();
						submit();
					}
				});
			});
		};
		if (this.mode === 'change') add('oldPassword', '当前主密码');
		add('password', this.mode === 'unlock' ? '主密码' : '新主密码');
		if (this.mode !== 'unlock') add('confirmation', '再次输入新主密码');
		errorEl = contentEl.createDiv('cos-modal-error');

		const actions = new Setting(contentEl);
		actions.settingEl?.addClass?.('cos-modal-actions-row');
		actions.addButton((button) => button.setButtonText('取消').onClick(() => this.close()))
			.addButton((button) => button.setButtonText('确认').setCta().onClick(submit));
		const first = inputs[0] as HTMLInputElement | undefined;
		first?.focus?.();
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
		decorateModal(this, 'cos-modal--wide');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: '批量预演（只读）' });
		contentEl.createEl('p', { cls: 'cos-modal-lead', text: '以下是本次批量的预演结果，尚未上传、下载或修改任何笔记。' });
		const plan = contentEl.createDiv('cos-plan');
		plan.textContent = this.text;
		const actions = contentEl.createDiv('cos-modal-actions');
		const button = (label: string, choice: BatchPreviewChoice): ButtonComponent =>
			new ButtonComponent(actions).setButtonText(label).onClick(() => { this.settle(choice); this.close(); });
		button('取消', 'cancel');
		button('仅预演', 'preview');
		button('开始执行', 'start').setCta();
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
		decorateModal(this);
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.heading });
		this.status = contentEl.createEl('p', { cls: 'cos-progress-status', text: '正在扫描笔记…' });
		contentEl.createDiv('cos-progress');
		const actions = contentEl.createDiv('cos-modal-actions');
		new ButtonComponent(actions).setButtonText('取消任务').onClick(() => { this.cancel(); this.update('正在取消，等待在途操作结束…'); });
	}
	update(text: string): void { if (this.status) this.status.textContent = text; }
	finish(): void { this.completed = true; this.close(); }
	override onClose(): void { if (!this.completed) this.cancel(); this.contentEl.empty(); }
}
export class BatchReportModal extends Modal {
	private copyStatus: HTMLElement | null = null;
	constructor(app: App, private readonly text: string, private readonly heading = '批量处理报告',
		private readonly help = '可选择文本手动复制；失败项保留原文，重跑可重试。') { super(app); }
	override onOpen(): void {
		decorateModal(this, 'cos-modal--wide');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.heading });
		const area = contentEl.createEl('textarea', { cls: 'cos-report-text' });
		area.value = this.text; area.readOnly = true; area.rows = 18;
		contentEl.createEl('p', { cls: 'cos-modal-lead', text: this.help });
		this.copyStatus = contentEl.createDiv('cos-copy-status');
		const actions = contentEl.createDiv('cos-modal-actions');
		new ButtonComponent(actions).setButtonText('复制报告').setCta().onClick(async () => {
			try {
				await navigator.clipboard.writeText(this.text);
				if (this.copyStatus) this.copyStatus.textContent = '已复制到剪贴板';
			} catch {
				area.focus(); area.select();
				if (this.copyStatus) this.copyStatus.textContent = '无法写入剪贴板，已选中文本，请手动复制';
			}
		});
	}
	override onClose(): void { this.copyStatus = null; this.contentEl.empty(); }
}
export function showBatchReport(app: App, text: string): void { new BatchReportModal(app, text).open(); }

/** 孤儿扫描是可选第二步；关闭仍展示已完成的链接报告。 */
class OrphanCheckModal extends Modal {
	private settled = false;
	constructor(app: App, private readonly summary: string, private readonly resolve: (enabled: boolean) => void) { super(app); }
	override onOpen(): void {
		decorateModal(this);
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: 'COS 链接检查已完成' });
		contentEl.createEl('p', { cls: 'cos-modal-summary', text: this.summary });
		contentEl.createEl('p', { cls: 'cos-modal-lead', text: '可选第二步：完整分页列举当前桶与前缀，报告未被引用的对象。需要 ListBucket/ListObjects 权限，可能需要解锁密钥。全程只读，不删除任何对象。' });
		const actions = contentEl.createDiv('cos-modal-actions');
		for (const [label, enabled] of [['仅查看链接报告', false], ['检测孤儿对象', true]] as const) {
			new ButtonComponent(actions).setButtonText(label).onClick(() => { this.settle(enabled); this.close(); });
		}
	}
	private settle(enabled: boolean): void { if (!this.settled) { this.settled = true; this.resolve(enabled); } }
	override onClose(): void { this.settle(false); this.contentEl.empty(); }
}
export function requestOrphanCheck(app: App, summary: string): Promise<boolean> {
	return new Promise(resolve => new OrphanCheckModal(app, summary, resolve).open());
}
export function showLinkCheckReport(app: App, text: string): void {
	new BatchReportModal(app, text, 'COS 链接体检报告（只读）', '点击“复制报告”复制完整文本；HTTP 206 仅表示范围可达，本命令不会修改笔记或 COS 对象。').open();
}
