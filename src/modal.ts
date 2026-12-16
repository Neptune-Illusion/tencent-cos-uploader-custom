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
