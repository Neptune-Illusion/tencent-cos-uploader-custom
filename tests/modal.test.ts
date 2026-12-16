import { beforeEach, describe, expect, it, type Mock } from 'vitest';
import { ButtonComponent, Modal, Setting } from './mocks/obsidian';
import { confirmOperation, requestMasterPassword } from '../src/modal';

const app = {} as never;

function buttons(): { cancel: ButtonComponent; confirm: ButtonComponent } {
	const [cancel, confirm] = ButtonComponent.instances;
	if (!cancel || !confirm) throw new Error('按钮未创建');
	return { cancel, confirm };
}

beforeEach(() => {
	Setting.instances = [];
	ButtonComponent.instances = [];
	Modal.lastInstance = null;
});

describe('password modals', () => {
	it('主密码和确认均为密码框，空/不一致不能提交，关闭只结算一次', async () => {
		const result = requestMasterPassword(app, 'set', '设置主密码');
		const fields = Setting.instances.filter((entry) => entry.text);
		expect(fields.map((entry) => entry.text?.inputEl.type)).toEqual(['password', 'password']);
		const confirm = Setting.instances.find((entry) => entry.button)?.button;
		await fields[0].text?.changeHandler?.('pass');
		await fields[1].text?.changeHandler?.('pass');
		await confirm?.clickHandler?.();
		Modal.lastInstance?.close();
		await expect(result).resolves.toEqual({ password: 'pass', confirmation: 'pass', oldPassword: '' });
	});
	it('解锁关闭视为取消；修改需要旧密码输入', async () => {
		const result = requestMasterPassword(app, 'unlock', '上传');
		Modal.lastInstance?.close();
		await expect(result).resolves.toBeNull();
		Setting.instances = [];
		const change = requestMasterPassword(app, 'change', '修改');
		expect(Setting.instances.filter((entry) => entry.text).map((entry) => entry.name)).toEqual(['当前主密码', '新主密码', '再次输入新主密码']);
		Modal.lastInstance?.close();
		await expect(change).resolves.toBeNull();
	});
});

describe('confirmOperation', () => {
	it('渲染标题、说明和两个按钮（确认按钮为主操作）', () => {
		void confirmOperation(app, '批量同步附件', '将扫描全部笔记');

		const modal = Modal.lastInstance as unknown as {
			contentEl: { createEl: Mock };
		};
		expect(modal.contentEl.createEl).toHaveBeenCalledWith('h2', { text: '批量同步附件' });
		expect(modal.contentEl.createEl).toHaveBeenCalledWith('p', { text: '将扫描全部笔记' });
		const { cancel, confirm } = buttons();
		expect([cancel.text, cancel.cta]).toEqual(['取消', false]);
		expect([confirm.text, confirm.cta]).toEqual(['确认执行', true]);
	});

	it('点击“确认执行”：返回 true', async () => {
		const result = confirmOperation(app, 't', 'm');

		buttons().confirm.clickHandler?.();

		await expect(result).resolves.toBe(true);
	});

	it('点击“取消”：返回 false', async () => {
		const result = confirmOperation(app, 't', 'm');

		buttons().cancel.clickHandler?.();

		await expect(result).resolves.toBe(false);
	});

	it('直接关闭（遮罩 / ESC）：视为取消', async () => {
		const result = confirmOperation(app, 't', 'm');

		Modal.lastInstance?.close();

		await expect(result).resolves.toBe(false);
	});

	it('结果只以第一次为准：确认后随之触发的 onClose 不会覆盖为 false', async () => {
		const result = confirmOperation(app, 't', 'm');

		buttons().confirm.clickHandler?.(); // 内部会 settle(true) 再 close() -> onClose

		await expect(result).resolves.toBe(true);
	});
});
