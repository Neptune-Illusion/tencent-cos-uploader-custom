import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';

interface CleanupScope {
	state: 'complete' | 'incomplete' | 'stale' | 'cancelled' | 'failed';
	recycle: 'native-verified' | 'disabled' | 'unknown';
	vaultName: string;
	bucket: string;
}

export interface SharedImage extends CleanupScope {
	key: string;
	references: readonly string[];
}

function blocked(scope: CleanupScope): string | undefined {
	if (scope.state !== 'complete' || !scope.vaultName || !scope.bucket) return '扫描不完整或已失效，已停止清理。';
	if (scope.recycle !== 'native-verified') return '未验证 COS 原生回收站，已停止清理。请检查主桶设置。';
	return undefined;
}

class SharedImageModal extends Modal {
	constructor(app: App, private readonly image: SharedImage, private readonly resolve: (value: boolean) => void) { super(app); }

	override onOpen(): void {
		this.modalEl.addClass('cos-modal');
		const { vaultName, bucket, key, references } = this.image;
		this.contentEl.createEl('h2', { text: '仍有笔记引用这张图片' });
		this.contentEl.createEl('p', { text: `当前库：${vaultName} · 主桶：${bucket}` });
		this.contentEl.createEl('p', { cls: 'cos-cleanup-path', text: key });
		this.contentEl.createEl('p', { text: '移入主桶原生回收站后，以下笔记将无法显示图片。备份桶保留。' });
		const referenceList = this.contentEl.createDiv('cos-cleanup-list cos-cleanup-references');
		for (const reference of references) {
			const link = referenceList.createEl('a', { cls: 'cos-reference-link', text: reference, attr: { href: '#' } });
			link.addEventListener('click', (event) => {
				event.preventDefault();
				void this.app.workspace?.openLinkText?.(reference, '', false);
			});
		}
		const actions = this.contentEl.createDiv('cos-modal-actions');
		new ButtonComponent(actions).setButtonText('保留图片').onClick(() => this.close());
		new ButtonComponent(actions).setButtonText('仍将此图移入回收站').onClick(() => {
			this.resolve(true);
			this.close();
		});
	}

	override onClose(): void {
		this.resolve(false);
		this.contentEl.empty();
	}
}

/** Only for one snapshot-bound object; the caller must revalidate before recycling. */
export function confirmSharedImage(app: App, image: SharedImage): Promise<boolean> {
	const reason = blocked(image);
	if (reason || !image.key || !image.references.length) {
		new Notice(reason ?? '缺少对象或引用信息，已保留图片。');
		return Promise.resolve(false);
	}
	return new Promise(resolve => new SharedImageModal(app, image, resolve).open());
}


export interface OrphanReport extends CleanupScope {
	scanId: string;
	snapshotHash: string;
	configFingerprint: string;
	/** 后端可以给出停用/阻断原因，UI 只展示，不自行推断安全状态。 */
	blockedReason?: string;
	objects: readonly { key: string; referenceCount: number | null; status: 'eligible' | 'retained-referenced' | 'retained-unknown' }[];
}

class OrphanSelectionModal extends Modal {
	private selected = new Set<string>();
	private settled = false;
	constructor(app: App, private readonly report: OrphanReport, private readonly resolve: (keys: string[]) => void) { super(app); }
	override onOpen(): void {
		this.modalEl.addClass('cos-modal');
		this.modalEl.addClass('cos-modal--wide');
		const { contentEl } = this;
		contentEl.createEl('h2', { text: '清理未引用的云端图片' });
		contentEl.createEl('p', { text: `当前库：${this.report.vaultName} · 主桶：${this.report.bucket}` });
		contentEl.createEl('p', { text: '主桶原生回收站已验证。仅检查当前库，其他库或网站可能仍在使用这些图片。保留备份桶。' });
		const list = contentEl.createDiv('cos-cleanup-list');
		let submit: ButtonComponent;
		const eligible = this.report.objects.filter(object => object.key && object.status === 'eligible' && object.referenceCount === 0);
		if (!eligible.length) contentEl.createEl('p', { text: '没有可清理的孤立对象。' });
		for (const object of eligible) {
			new Setting(list).setName(object.key).setClass('cos-cleanup-path')
				.addToggle(toggle => toggle.setValue(false).onChange(value => {
					if (value) this.selected.add(object.key); else this.selected.delete(object.key);
					submit.setDisabled(!this.selected.size).setButtonText(`移入回收站（${this.selected.size}）`);
				}));
		}
		const actions = contentEl.createDiv('cos-modal-actions');
		new ButtonComponent(actions).setButtonText('取消').onClick(() => this.close());
		new Setting(actions).addButton(button => {
			submit = button.setButtonText('移入回收站（0）').setDisabled(true).onClick(() => {
				if (!this.selected.size) return;
				this.settle([...this.selected]);
				this.close();
			});
		});
	}
	override onClose(): void { this.settle([]); this.contentEl.empty(); }
	private settle(keys: string[]): void { if (!this.settled) { this.settled = true; this.resolve(keys); } }
}

/** Returns explicit selections only. Caller binds cleanup to this scan and revalidates. */
export function selectOrphans(app: App, report: OrphanReport): Promise<string[]> {
	const reason = report.blockedReason ?? blocked(report);
	if (reason || !report.scanId || !report.snapshotHash || !report.configFingerprint) {
		new Notice(reason ?? '扫描标识不完整，已停止清理。');
		return Promise.resolve([]);
	}
	return new Promise(resolve => new OrphanSelectionModal(app, report, resolve).open());
}

/** The backend owns the Vault, primary prefix and fresh reference/recycle checks. */
export interface CleanupBackend {
	scanOrphans(): Promise<OrphanReport>;
	checkProtection?(): Promise<boolean>;
	cancelPending?(): void;
	cleanupSelected(input: Pick<OrphanReport, 'scanId' | 'snapshotHash' | 'configFingerprint'> & { keys: string[] }):
		Promise<{ state: CleanupScope['state']; recycleOutcome: 'native-recycled' | 'unknown'; recycled: string[] }>;
}

export function addCleanupAction(app: App, parent: HTMLElement, backend?: CleanupBackend): void {
	const row = new Setting(parent).setName('清理云端孤立图片');
	row.setDesc(backend ? '仅扫描当前库。删除图片链接或笔记后，无引用图片自动回收，共享图片逐张确认。保留备份桶。'
		: '尚未接入安全清理服务，无法验证 COS 原生回收站。云端清理不可用。');
	let cancelButton: ButtonComponent | undefined;
	row.addButton(button => button.setButtonText('扫描并选择').setDisabled(!backend).onClick(async () => {
		if (!backend) return;
		button.setDisabled(true).setButtonText('扫描中…');
		cancelButton?.setDisabled(false);
		try {
			if (backend.checkProtection && !await backend.checkProtection()) {
				new Notice('COS 原生回收站保护未通过，已停用云端回收。');
				return;
			}
			const report = await backend.scanOrphans();
			if (report.blockedReason) {
				new Notice(`云端回收已停用：${report.blockedReason}`);
				return;
			}
			const { scanId, snapshotHash, configFingerprint } = report;
			button.setButtonText('等待选择…');
			const keys = await selectOrphans(app, report);
			if (!keys.length) return;
			button.setButtonText('复核并回收中…');
			const result = await backend.cleanupSelected({ scanId, snapshotHash, configFingerprint, keys });
			new Notice(result.state === 'complete' && result.recycleOutcome === 'native-recycled'
				? `已移入回收站：${result.recycled.length} / ${keys.length} 张。`
				: '未能确认全部回收结果，请检查主桶并重新扫描。');
		} catch {
			new Notice('云端清理中断，请检查主桶和回收站状态后重新扫描。');
		} finally {
			cancelButton?.setDisabled(true);
			button.setDisabled(false).setButtonText('扫描并选择');
		}
	}));
	new Setting(parent).setName('取消云端回收等待').setDesc('仅取消当前扫描或延迟等待，不会删除任何对象。').addButton(button => {
		cancelButton = button.setButtonText('取消等待').setDisabled(true).onClick(() => {
			backend?.cancelPending?.();
			new Notice('已取消云端回收等待，未删除任何对象。');
		});
	});
}
