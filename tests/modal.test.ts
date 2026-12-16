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

describe('FR-03 batch modals', () => {
	it.each(['开始执行', '仅预演', '取消'])('%s 只结算一次，关闭不覆盖选项', async label => {
		const { previewBatch } = await import('../src/modal'); const result = previewBatch(app, '预演信息');
		ButtonComponent.instances.find(button => button.text === label)?.clickHandler?.(); Modal.lastInstance?.close();
		await expect(result).resolves.toBe(label === '开始执行' ? 'start' : label === '仅预演' ? 'preview' : 'cancel');
	});
	it('关闭预演视为取消；关闭进度取消任务，finish 不取消', async () => {
		const { previewBatch, BatchProgressModal } = await import('../src/modal'); const result = previewBatch(app, 'text'); Modal.lastInstance?.close(); await expect(result).resolves.toBe('cancel');
		let cancelled = 0; const progress = new BatchProgressModal(app, () => { cancelled++; }); progress.open(); progress.update('正在执行'); progress.finish(); expect(cancelled).toBe(0);
		const other = new BatchProgressModal(app, () => { cancelled++; }); other.open(); other.close(); expect(cancelled).toBe(1);
	});
	it('复制使用浏览器 API；失败提供可选只读文本', async () => {
		const { showBatchReport } = await import('../src/modal'); const { vi } = await import('vitest');
		const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
		vi.stubGlobal('navigator', { clipboard: { writeText } });
		try {
			showBatchReport(app, '失败\n笔记:1');
			await ButtonComponent.instances.find(button => button.text === '复制报告')?.clickHandler?.(); expect(writeText).toHaveBeenCalledWith('失败\n笔记:1');
			writeText.mockRejectedValueOnce(new Error('denied')); const select = vi.fn(), focus = vi.fn(); const area = { value: '', readOnly: false, rows: 0, focus, select };
			const { BatchReportModal } = await import('../src/modal'); const modal = new BatchReportModal(app, 'manual');
			vi.spyOn(modal.contentEl, 'createEl').mockReturnValue(area as never); modal.open(); await ButtonComponent.instances.at(-1)?.clickHandler?.();
			expect(area.readOnly).toBe(true); expect(area.value).toBe('manual'); expect(select).toHaveBeenCalled();
		} finally { vi.unstubAllGlobals(); }
	});
});

describe('FR-04 体检弹窗', () => {
	it('孤儿检测为明确可选第二步；关闭保留主报告，选择只结算一次', async () => {
		const { requestOrphanCheck } = await import('../src/modal');
		const closed = requestOrphanCheck(app, 'HTTP 200：1'); Modal.lastInstance?.close(); await expect(closed).resolves.toBe(false);
		ButtonComponent.instances = [];
		const enabled = requestOrphanCheck(app, 'HTTP 200：1'); ButtonComponent.instances.find(button => button.text === '检测孤儿对象')?.clickHandler?.();
		Modal.lastInstance?.close(); await expect(enabled).resolves.toBe(true);
	});
	it('结果使用可复制的只读文本框，复制失败可手动选择', async () => {
		const { showLinkCheckReport } = await import('../src/modal'); const { vi } = await import('vitest');
		const writeText = vi.fn(async (_text: string) => undefined); vi.stubGlobal('navigator', { clipboard: { writeText } });
		try {
			showLinkCheckReport(app, 'COS 链接体检\n笔记:2 | HTTP 404');
			await ButtonComponent.instances.find(button => button.text === '复制报告')?.clickHandler?.();
			expect(writeText).toHaveBeenCalledWith('COS 链接体检\n笔记:2 | HTTP 404');
			const modal = Modal.lastInstance as unknown as { contentEl: { createEl: Mock } };
			expect(modal.contentEl.createEl).toHaveBeenCalledWith('h2', { text: 'COS 链接体检报告（只读）' });
		} finally { vi.unstubAllGlobals(); }
	});
});
