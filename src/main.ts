import {
	Editor,
	MarkdownFileInfo,
	MarkdownView,
	Notice,
	Platform,
	Plugin,
	TFile,
} from 'obsidian';
import {
	buildRemoteAttachmentLink,
	extractAttachmentLinks,
	type Replacement,
} from './attachment-links';
import { ImageResizer } from './image-resizer';
import { confirmOperation, requestMasterPassword, previewBatch, BatchProgressModal, showBatchReport, requestOrphanCheck, showLinkCheckReport } from './modal';
import { LinkChecker, formatLinkCheckReport } from './link-checker';
import { CosClient } from './cos-client';
import { defaultObjectOrigin, parseConfiguredCosUrl } from './domain-policy';
import { resolveLocalAttachment, isUploadableAttachment } from './attachment-resolver';
import { shouldExcludeNote } from './exclusion-rules';
import { NoteTransaction, type EditorBinding } from './note-transaction';
import { NoteSyncService, redactReport, type NoteResult } from './note-sync-service';
import { BatchRunner, formatBatchPlan, formatBatchReport } from './batch-runner';
import { CredentialVault } from './credential-vault';
import { DedupeIndex } from './dedupe-index';
import { TransferStatistics } from './transfer-statistics';
import { normalizeSettings, SettingsStore } from './settings-store';
import { TencentCosSettingTab } from './settings';
import {
	DEFAULT_SETTINGS,
	type AttachmentLink,
	type SyncStats,
	type TencentCosSettings,
} from './types';
import { TencentCosUploader } from './uploader';
import { RemoteDeletionCoordinator, type RemoteDeletionAdapter } from './remote-deletion';
import { confirmSharedImage, type CleanupBackend } from './cleanup-ui';
import {
	getErrorMessage,
} from './utils';

const AUTO_UPLOAD_DELAY_MS = 500;
const AUTO_UPLOAD_MAX_RETRIES = 2;
const UPLOADER_NOT_READY = 'COS 上传器未初始化，请检查配置';

type EditorInfo = MarkdownView | MarkdownFileInfo;

export default class TencentCosPlugin extends Plugin {
	override settings: TencentCosSettings = { ...DEFAULT_SETTINGS };
	uploader: TencentCosUploader | null = null;

	private settingsStore: SettingsStore | null = null;
	private dedupeIndex: DedupeIndex | null = null;
	credentialVault: CredentialVault | null = null;
	private readonly pendingLockedUploads = new Map<string, string>();
	private unloaded = false;
	private credentialGeneration = 0;
	private readonly pendingAutoUploads = new Map<string, number>();
	/** 首次完成配置并连接成功时，提示一次“配置已完成” */
	private awaitingFirstSetup = false;
	private noteTransaction: NoteTransaction | null = null;
	private vaultRevision = 0;
	private activeBatch: BatchRunner | null = null;
	private batchPending = false;
	private batchProgress: BatchProgressModal | null = null;
	private activeLinkCheck: LinkChecker | null = null;
	private linkProgress: BatchProgressModal | null = null;
	private permanentModeConfirmed = false;
	private readonly downloadPaths = new Map<string, number>();
	/** 最近一次编辑器快照，用于识别删除前的 COS 链接。 */
	private readonly noteSnapshots = new Map<string, string>();
	private readonly pendingRemoteDeletionChecks = new Map<string, { previous: string; next: string; timer: number }>();
	private readonly suppressedRemoteDeletionNotes = new Set<string>();
	private cleanupCoordinator: RemoteDeletionCoordinator | null = null;
	cleanupBackend?: CleanupBackend;

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.cleanupBackend = this.createCleanupBackend();
		for (const event of ['modify', 'create', 'delete', 'rename'] as const) this.registerEvent(this.app.vault.on(event as 'modify', (file, oldPath?: string) => {
			this.vaultRevision++;
			if (event === 'rename' && file instanceof TFile && oldPath) {
				const snapshot = this.noteSnapshots.get(oldPath);
				if (snapshot !== undefined) { this.noteSnapshots.delete(oldPath); this.noteSnapshots.set(file.path, snapshot); }
				const pending = this.pendingRemoteDeletionChecks.get(oldPath);
				if (pending) { window.clearTimeout(pending.timer); this.pendingRemoteDeletionChecks.delete(oldPath); this.pendingRemoteDeletionChecks.set(file.path, { ...pending, timer: window.setTimeout(() => void this.flushRemovedCosLinks(file), this.settings.recycleDelaySeconds * 1000) }); }
			}
			if (event === 'delete' && file instanceof TFile) void this.handleDeletedNote(file);
			if (event === 'modify' && file instanceof TFile && file.extension.toLowerCase() === 'md') {
				const revision = this.vaultRevision;
				void this.app.vault.read(file).then(text => { if (revision === this.vaultRevision) this.noteSnapshots.set(file.path, text); }).catch(() => undefined);
			}
		}));
		this.awaitingFirstSetup = !this.isConfigured();

		this.addSettingTab(new TencentCosSettingTab(this.app, this));
		this.registerImagePostProcessor();
		if (Platform.isDesktop) new ImageResizer(this).register();
		this.registerEditorEvents();
		this.registerMenuEvents();
		this.registerCommands();

		// 启动阶段 vault 会为每个已有文件触发 create，等布局就绪后再监听
		this.app.workspace.onLayoutReady(() => {
			for (const file of this.app.vault.getFiles().filter(item => item instanceof TFile && item.extension.toLowerCase() === 'md')) {
				const revision = this.vaultRevision;
				void this.app.vault.read(file).then(text => { if (revision === this.vaultRevision) this.noteSnapshots.set(file.path, text); }).catch(() => undefined);
			}
			this.registerEvent(
				this.app.vault.on('create', (file) => {
					if (file instanceof TFile) {
						this.scheduleAutoUpload(file);
						if (file.extension.toLowerCase() === 'md') {
							const revision = this.vaultRevision;
							void this.app.vault.read(file).then(text => { if (revision === this.vaultRevision) this.noteSnapshots.set(file.path, text); }).catch(() => undefined);
						}
					}
				}),
			);
		});

		if (this.awaitingFirstSetup) {
			new Notice('请先在设置中配置腾讯云 COS 信息！');
		} else {
			void this.initUploader({ silent: true });
		}
	}

	override onunload(): void {
		this.activeBatch?.cancel();
		void this.dedupeIndex?.flush();
		this.unloaded = true;
		this.lockCredentials();
		this.pendingLockedUploads.clear();
		for (const timer of this.pendingAutoUploads.values()) {
			window.clearTimeout(timer);
		}
		this.pendingAutoUploads.clear();
		this.cleanupCoordinator?.cancelPending();
		for (const pending of this.pendingRemoteDeletionChecks.values()) window.clearTimeout(pending.timer);
		this.pendingRemoteDeletionChecks.clear();
		this.suppressedRemoteDeletionNotes.clear();
		new Notice('你的图床插件已卸载!');
	}

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData(), (message) => new Notice(message));
		this.settingsStore = new SettingsStore(this.settings, (settings) => this.saveData(settings));
		this.credentialVault = new CredentialVault(this.settingsStore);
		if (this.settingsStore.recoveryRequired) new Notice('密文配置损坏，请恢复原数据；已阻止自动保存和凭据请求');
	}
	private services(): { store: SettingsStore; vault: CredentialVault } {
		this.settingsStore ??= new SettingsStore(this.settings, (settings) => this.saveData(settings));
		this.credentialVault ??= new CredentialVault(this.settingsStore);
		return { store: this.settingsStore, vault: this.credentialVault };
	}
	async saveSettings(): Promise<void> {
		const { store } = this.services();
		const previous = store.value;
		const credentialChanged = ['secretId', 'secretKey', 'backupSecretId', 'backupSecretKey', 'bucket', 'region'].some(
			(key) => previous[key as keyof TencentCosSettings] !== this.settings[key as keyof TencentCosSettings]);
		if (credentialChanged) this.lockCredentials();
		try { Object.assign(this.settings, await store.save(this.settings)); }
		catch (error) { Object.assign(this.settings, store.value); throw error; }
	}
	lockCredentials(): void {
		this.activeBatch?.cancel();
		this.activeLinkCheck?.cancel();
		this.credentialGeneration++;
		this.uploader = null;
		this.credentialVault?.lock();
	}
	async manageMasterPassword(mode: 'set' | 'change' | 'clear'): Promise<void> {
		const fields = await requestMasterPassword(this.app, mode === 'clear' ? 'unlock' : mode,
			mode === 'clear' ? '清除主密码前验证身份' : mode === 'set' ? '设置主密码' : '修改主密码');
		if (!fields) return;
		if (mode === 'clear' && !await confirmOperation(this.app, '清除密钥加密', '将主桶和独立备份 SecretKey 写回明文。确认继续？')) return;
		const { store, vault } = this.services();
		// 当前表单的普通字段先串行保存；密文事务自身只在持久化成功后切换。
		await this.saveSettings();
		if (mode === 'set') await vault.setMasterPassword(fields.password, fields.confirmation);
		else if (mode === 'change') await vault.changeMasterPassword(fields.oldPassword, fields.password, fields.confirmation);
		else await vault.clearMasterPassword(fields.password);
		Object.assign(this.settings, store.value);
		this.lockCredentials();
  if (mode === 'clear' && !this.unloaded) await this.initUploader({ silent: true });
	}
	async updateSecret(role: 'primary' | 'backup', value: string): Promise<void> {
		const { store, vault } = this.services();
		let password: string | undefined;
		if (this.settings.encryptSecretKey) {
			const fields = await requestMasterPassword(this.app, 'unlock', '验证主密码以更新密文 SecretKey');
			if (!fields) return;
			password = fields.password;
		}
		await vault.updateSecret(role, value, password);
		Object.assign(this.settings, store.value);
		this.lockCredentials();
	}
	async updateBackupCredentials(secretId: string, secretKey: string): Promise<void> {
		const { store, vault } = this.services();
		let password: string | undefined;
		if (store.value.encryptSecretKey) {
			const fields = await requestMasterPassword(this.app, 'unlock', '验证主密码以保存备份账号');
			if (!fields) return;
			password = fields.password;
		}
		await vault.updateBackupCredentials(secretId.trim(), secretKey, password);
		Object.assign(this.settings, store.value);
		this.lockCredentials();
	}
	async initUploader(options?: { silent?: boolean }): Promise<void> {
		this.uploader = null;
		if (!this.isConfigured()) return;
		const { vault } = this.services();
		if (vault.state !== 'plain' && vault.state !== 'unlocked') return;
		try {
			const uploader = this.createUploader();
			this.uploader = uploader;
			if (await uploader.testConnection()) {
				if (this.awaitingFirstSetup) { new Notice('腾讯云 COS 配置已完成！'); this.awaitingFirstSetup = false; }
			} else if (!options?.silent) new Notice('COS连接测试失败，请检查配置');
		} catch {
			console.error('COSUploader初始化失败：请检查凭据和配置');
			if (!options?.silent) new Notice('插件初始化失败：请先配置腾讯云 SecretId 和 SecretKey');
		}
	}
	private createUploader(): TencentCosUploader {
		const { vault } = this.services();
		const directory = this.manifest.dir ?? `${this.app.vault.configDir ?? '.obsidian'}/plugins/${this.manifest.id ?? 'tencent-cos-uploader-custom'}`;
		this.dedupeIndex ??= new DedupeIndex(this.app.vault.adapter, `${directory}/cos-index.v1.json`, (message) => new Notice(message));
		return new TencentCosUploader(this.settings, { credentials: (role) => vault.getCredentials(role), index: this.dedupeIndex, warn: (message) => new Notice(message) });
	}
	async rebuildDedupeIndex(): Promise<void> {
		await (await this.ensureUploader('重建去重索引')).rebuildDedupeIndex();
	}
	private isConfigured(): boolean {
		const { secretId, secretKey, bucket, region, encryptSecretKey, secretKeyEncrypted } = this.settings;
		return Boolean(secretId && (encryptSecretKey ? secretKeyEncrypted : secretKey) && bucket && region);
	}
	async ensureUploader(reason = '执行 COS 操作', options: { resumePending?: boolean } = {}): Promise<TencentCosUploader> {
		if (this.unloaded) throw new Error('插件已卸载');
		if (this.uploader) return this.uploader;
		if (!this.isConfigured()) throw new Error(UPLOADER_NOT_READY);
		const { vault } = this.services();
		if (!await vault.ensureUnlocked(async () => (await requestMasterPassword(this.app, 'unlock', reason))?.password ?? null)) {
			throw new Error('已取消密钥解锁，原文和本地文件已保留');
		}
		if (this.unloaded) throw new Error('插件已卸载');
		this.uploader ??= this.createUploader();
		if (options.resumePending !== false) void this.resumeLockedUploads();
		return this.uploader;
	}
	private assertOperationActive(generation: number): void {
		if (this.unloaded || generation !== this.credentialGeneration) throw new Error('密钥已锁定、配置已变更或插件已卸载，已保留原文和本地文件');
	}
	private async tryEnsureUploader(message = UPLOADER_NOT_READY): Promise<TencentCosUploader | null> {
		if (!this.uploader && !this.settings.encryptSecretKey) { new Notice(message); return null; }
		try { return await this.ensureUploader(); }
		catch (error) { new Notice(getErrorMessage(error)); return null; }
	}
	private isLocked(): boolean {
		return this.settings.encryptSecretKey && this.credentialVault?.state !== 'unlocked';
	}
	private async resumeLockedUploads(): Promise<void> {
		if (this.settings.manualUploadMode || this.isLocked() || this.unloaded) return;
		for (const [path, notePath] of this.pendingLockedUploads) {
			this.pendingLockedUploads.delete(path);
			const file = this.app.vault.getAbstractFileByPath(path);
			const note = this.app.vault.getAbstractFileByPath(notePath);
			if (file instanceof TFile && note instanceof TFile && note.extension === 'md') await this.runAutoUpload(file, 0, note);
		}
	}

	// ---------------------------------------------------------------------
	// 事件与命令注册
	// ---------------------------------------------------------------------

	/** 阅读模式下将 alt 中的 `*宽度` 后缀应用为图片宽度 */
	private registerImagePostProcessor(): void {
		this.registerMarkdownPostProcessor((element) => {
			element.querySelectorAll('img').forEach((img) => {
				const match = /\*(\d+)$/.exec(img.getAttribute('alt') ?? '');
				if (!match?.[1]) return;
				const width = Number.parseInt(match[1], 10);
				if (width >= 50) {
					img.setCssStyles({ width: `${width}px`, height: 'auto' });
				}
			});
		});
	}

	private registerEditorEvents(): void {
		const { workspace } = this.app;
		this.registerEvent(workspace.on('editor-change', (editor: Editor, info: EditorInfo) => {
			this.vaultRevision++;
			const note = info?.file;
			if (!note || note.extension.toLowerCase() !== 'md') return;
			const next = editor.getValue();
			const previous = this.noteSnapshots.get(note.path);
			this.noteSnapshots.set(note.path, next);
			if (previous !== undefined) void this.handleRemovedCosLinks(note, previous, next);
			else void this.app.vault.read(note).then((diskText) => {
				if (diskText !== next) void this.handleRemovedCosLinks(note, diskText, next);
			}).catch(() => undefined);
		}));

		this.registerEvent(
			workspace.on('editor-drop', (event, editor, info) => {
				if (event.defaultPrevented) return;
				const files = Array.from(event.dataTransfer?.files ?? []);
				if (files.length === 0 || this.settings.manualUploadMode) return;

				if (this.isExcludedEditor(info, editor)) return;
				if (this.isLocked()) { new Notice('COS 密钥已锁定，请先在设置中解锁；附件将保存在本地'); return; }
				event.preventDefault();
				event.stopPropagation();
				void this.uploadFilesIntoEditor(files, editor, info);
			}),
		);

		this.registerEvent(
			workspace.on('editor-paste', (event, editor, info) => {
				if (event.defaultPrevented) return;
				if (this.settings.manualUploadMode) return;

				// 必须同步拷贝：异步等待之后剪贴板数据可能已失效
				const files = Array.from(
					event.clipboardData?.files ?? [],
				).filter((file) => this.isUploadableFile(file));
				if (files.length === 0) return;

				if (this.isExcludedEditor(info, editor)) return;
				if (this.isLocked()) { new Notice('COS 密钥已锁定，请先在设置中解锁；附件将保存在本地'); return; }
				event.preventDefault();
				void this.uploadFilesIntoEditor(files, editor, info);
			}),
		);

		this.registerEvent(
			workspace.on('editor-menu', (menu, editor, info) => {
				const selection = editor.getSelection();
				if (!selection.trim()) return;

				const localLinks = extractAttachmentLinks(selection).filter(
					(link) => !link.isExternal,
				);
				if (localLinks.length === 0) return;

				menu.addItem((item) =>
					item
						.setTitle('上传附件到 COS')
						.setIcon('upload-cloud')
						.onClick(() => {
							return this.uploadSelectedLinks(
								editor,
								info,
								selection,
								localLinks,
							);
						}),
				);
			}),
		);
	}

	private registerMenuEvents(): void {
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFile) || file.extension !== 'md') return;

				menu.addItem((item) =>
					item
						.setTitle('本地附件转存 COS')
						.setIcon('upload-cloud')
						.onClick(() => {
							return this.syncNoteFromMenu(file);
						}),
				);
				menu.addItem((item) =>
					item
						.setTitle('刷新图片有效期')
						.setIcon('refresh-cw')
						.onClick(() => {
							return this.refreshNoteImageExpiry(file);
						}),
				);
			}),
		);
	}

	private registerCommands(): void {
		this.addCommand({ id: 'sync-all-vault-attachments-to-cos', name: '批量同步库内附件到 COS', callback: () => this.runBatch('upload') });
		this.addCommand({ id: 'download-all-cos-attachments-to-vault', name: '批量下载 COS 附件到本地', callback: () => this.runBatch('download') });
		this.addCommand({ id: 'check-cos-links', name: '检查 COS 链接（体检）', callback: () => this.checkCosLinks() });
		this.addCommand({ id: 'upload-current-note-images-to-cos', name: '上传当前笔记图片到 COS', callback: () => this.uploadCurrentNoteImages() });
	}
	private createCleanupBackend(): CleanupBackend {
		const adapter: RemoteDeletionAdapter = {
			listNotes: () => this.app.vault.getFiles().filter(file => file instanceof TFile && ['md', 'canvas', 'json', 'html', 'htm', 'txt', 'csv', 'xml'].includes(file.extension.toLowerCase())).map(file => file.path),
			readNote: async path => { const file = this.app.vault.getAbstractFileByPath(path); if (!(file instanceof TFile)) throw new Error('文件不存在'); return this.app.vault.read(file); },
			getEditorTexts: () => this.app.workspace.getLeavesOfType('markdown').flatMap(leaf => { const view = leaf.view as MarkdownView; return view?.editor ? [view.editor.getValue()] : []; }),
			getRevision: () => this.vaultRevision,
			getGeneration: () => this.credentialGeneration,
			getFingerprint: () => JSON.stringify({ bucket: this.settings.bucket, region: this.settings.region, prefix: this.settings.prefix, customDomain: this.settings.customDomain, autoRecycleCos: this.settings.autoRecycleCos, recycleOnLinkRemoval: this.settings.recycleOnLinkRemoval, recycleOnNoteDelete: this.settings.recycleOnNoteDelete }),
			getSettings: () => ({ bucket: this.settings.bucket, region: this.settings.region, prefix: this.settings.prefix, customDomain: this.settings.customDomain, allowCustomCdnDomain: this.settings.allowCustomCdnDomain, publicRead: this.settings.publicRead, expiration: this.settings.expiration }),
			getCandidates: async () => (await this.ensureUploader('扫描 COS 孤立对象')).listPrimaryImageObjects(),
			archiveObject: async (key, guard) => { await (await this.ensureUploader('回收 COS 对象')).deleteObject(key, guard); },
			checkProtection: async () => { await (await this.ensureUploader('验证 COS 回收保护')).assertRecycleProtection(); return true; },
			isImageKey: key => /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(key),
		};
		this.cleanupCoordinator = new RemoteDeletionCoordinator(adapter);
		return {
			checkProtection: () => this.cleanupCoordinator!.checkProtection(),
			cancelPending: () => this.cleanupCoordinator!.cancelPending(),
			scanOrphans: async () => {
				const uploader = await this.ensureUploader('扫描 COS 孤立对象');
				let recycle: 'native-verified' | 'unknown' = 'unknown';
				try { await uploader.assertRecycleProtection(); recycle = 'native-verified'; } catch { /* fail closed: UI will disable cleanup */ }
				const review = recycle === 'native-verified' ? await this.cleanupCoordinator!.scanOrphans() : { complete: false, safe: [], shared: [], references: new Map<string, string[]>(), revision: this.vaultRevision, generation: this.credentialGeneration, fingerprint: JSON.stringify({ bucket: this.settings.bucket, region: this.settings.region, prefix: this.settings.prefix, customDomain: this.settings.customDomain }), reason: 'scan-failed' as const };
				return { state: review.complete ? 'complete' : 'incomplete', recycle, vaultName: this.app.vault.getName(), bucket: this.settings.bucket,
					scanId: `${review.revision}-${review.generation}`, snapshotHash: String(review.revision), configFingerprint: review.fingerprint,
					objects: [...review.safe, ...review.shared].map(key => ({ key, referenceCount: review.references.get(key)?.length ?? 0, status: review.shared.includes(key) ? 'retained-referenced' as const : 'eligible' as const })) };
			},
			cleanupSelected: async input => {
				if (!await this.cleanupCoordinator!.checkProtection()) return { state: 'failed', recycleOutcome: 'unknown', recycled: [] };
				const current = await this.cleanupCoordinator!.scanOrphans();
				if (!current.complete || `${current.revision}-${current.generation}` !== input.scanId || String(current.revision) !== input.snapshotHash || current.fingerprint !== input.configFingerprint) return { state: 'stale', recycleOutcome: 'unknown', recycled: [] };
				const result = await this.cleanupCoordinator!.archive(input.keys);
				return { state: result.complete ? 'complete' : 'stale', recycleOutcome: result.complete && result.archived.length === input.keys.length ? 'native-recycled' : 'unknown', recycled: result.archived };
			},
		};
	}
	private async uploadCurrentNoteImages(): Promise<void> {
		// 在任何异步解锁/确认前固定笔记身份。
		const note = this.app.workspace.getActiveFile();
		if (!note) { new Notice('没有活动笔记'); return; }
		if (note.extension.toLowerCase() !== 'md') { new Notice('当前文件不是 Markdown 笔记'); return; }
		try {
			const text = (await this.transaction().snapshot(note)).text;
			if (shouldExcludeNote(this.app, note, this.settings, text).excluded) { new Notice('该笔记被排除规则跳过'); return; }
			const service = await this.syncService(true);
			if (!await this.confirmPermanent(service.settings)) return;
			const result = await service.run(note, { mode: 'images-only', includeExternalImages: false, permanentConfirmed: true });
			if (result.excluded) { new Notice('该笔记被排除规则跳过'); return; }
			new Notice(result.referenceCount ? `当前笔记图片上传：成功 ${result.uploadedCount}，失败 ${result.failedCount}，去重 ${result.dedupedCount}` : '当前笔记没有可上传的本地图片');
			this.notifyCleanup(result);
			if (result.failures.length) showBatchReport(this.app, redactReport(result.failures.map(failure => `${failure.notePath}:${failure.line ?? ''} | ${failure.raw ?? failure.key ?? ''} | ${failure.reason}`).join('\n')));
		} catch (error) { new Notice(`当前笔记图片上传失败：${getErrorMessage(error)}`); }
	}
	private async checkCosLinks(): Promise<void> {
		if (this.activeLinkCheck) { new Notice('已有 COS 链接体检正在运行'); return; }
		const settings = { ...this.settings }, generation = this.credentialGeneration;
		try { defaultObjectOrigin(settings); } catch { new Notice('请先配置合法的 COS 存储桶和地域'); return; }
		const checker = new LinkChecker(this.app, settings, async note => (await this.transaction().snapshot(note)).text, () => this.vaultRevision);
		this.activeLinkCheck = checker;
		let progress = new BatchProgressModal(this.app, () => checker.cancel(), 'COS 链接体检（只读）');
		this.linkProgress = progress;
		const update = (state: { phase: string; completed: number; total: number }): void => progress.update(`${state.phase === 'scan' ? '扫描笔记' : state.phase === 'check' ? '检查原 URL' : '列举对象页'} ${state.completed}${state.total ? `/${state.total}` : ''}`);
		try {
			progress.open();
			const report = await checker.scan(update);
			await checker.check(report, update);
			progress.finish(); this.linkProgress = null;
			if (!checker.token.cancelled && report.scanComplete && await requestOrphanCheck(this.app, formatLinkCheckReport(report).split('\n').slice(0, 4).join('\n'))) {
				try {
					if (checker.token.cancelled) throw new Error('操作已取消');
					const { vault } = this.services();
					if (!await vault.ensureUnlocked(async () => (await requestMasterPassword(this.app, 'unlock', '孤儿对象只读列举'))?.password ?? null)) throw new Error('已取消密钥解锁');
					this.assertOperationActive(generation);
					if (!checker.token.cancelled) {
						const credentials = vault.getCredentials('primary');
						if (!credentials.secretId || !credentials.secretKey) throw new Error('COS 凭据不可用');
						const client = new CosClient(settings, credentials);
						progress = new BatchProgressModal(this.app, () => checker.cancel(), '孤儿对象检测（只读）'); this.linkProgress = progress; progress.open();
						await checker.findOrphans(report, client, update);
					}
				} catch { report.orphans = { state: 'incomplete', objects: [], totalBytes: 0, message: '无法列举孤儿对象：密钥未解锁、凭据不可用或操作已取消；链接检查结果仍保留' }; }
			}
			report.cancelled = checker.token.cancelled;
			if (!this.unloaded) showLinkCheckReport(this.app, formatLinkCheckReport(report));
		} catch { if (!this.unloaded) new Notice('COS 链接体检失败，请检查配置或笔记读取状态'); }
		finally { progress.finish(); this.linkProgress = null; this.activeLinkCheck = null; }
	}
	private transaction(): NoteTransaction { return this.noteTransaction ??= new NoteTransaction(this.app); }
	private async syncService(readonlyPlan = false): Promise<NoteSyncService> {
		const uploader = await this.ensureUploader('执行 COS 操作', { resumePending: !readonlyPlan });
		const generation = this.credentialGeneration;
		return new NoteSyncService(this.app, this.transaction(), uploader.snapshot(), { ...this.settings },
			() => this.assertOperationActive(generation), () => this.vaultRevision, path => { this.downloadPaths.set(path, Date.now() + 60_000); });
	}
	private isExcludedEditor(info: EditorInfo, editor: Editor): boolean {
		return !!info.file && shouldExcludeNote(this.app, info.file, this.settings, this.settings.excludedTags.trim() ? editor.getValue() : undefined).excluded;
	}
	private binding(editor: Editor, info: EditorInfo): EditorBinding {
		return { editor, get file() { return info.file; }, save: info instanceof MarkdownView ? () => info.save() : undefined };
	}
	private async confirmPermanent(settings = this.settings): Promise<boolean> {
		if (!settings.deleteLocalAfterUpload || settings.deleteMode !== 'permanent') return true;
		const confirmed = await confirmOperation(this.app, '永久删除本地附件', '已校验成功、链接落盘且没有剩余本地引用的源文件将永久删除，不可恢复。Markdown 永不删除。');
		if (confirmed) this.permanentModeConfirmed = true;
		return confirmed;
	}
	private async runBatch(direction: 'upload' | 'download'): Promise<void> {
		if (this.activeBatch || this.batchPending) { new Notice('已有批量任务正在运行，请在进度窗口查看或取消'); return; }
		// Reserve before awaiting unlock so repeated commands cannot overlap planning.
		if (!this.isConfigured()) { new Notice('请先配置 COS 设置'); return; }
		const generation = this.credentialGeneration;
		let progress: BatchProgressModal | undefined;
		// The pending marker spans unlock, planning and preview as well as execution.
		this.batchPending = true;
		try {
			const service = await this.syncService(true);
			const runner = new BatchRunner(this.app, service); this.activeBatch = runner;
			progress = new BatchProgressModal(this.app, () => runner.cancel()); this.batchProgress = progress; progress.open();
			const plan = await runner.plan(direction, count => progress?.update(`正在预演，已扫描 ${count} 篇笔记…`));
			progress.finish(); progress = undefined; this.batchProgress = null;
			const choice = runner.token.cancelled ? 'cancel' : await previewBatch(this.app, formatBatchPlan(plan));
			if (choice === 'preview') { new Notice('批量预演完成：未执行任何操作'); return; }
			if (choice !== 'start') return;
			this.assertOperationActive(generation);
			// Starting the preview explicitly confirms the displayed permanent deletion policy.
			progress = new BatchProgressModal(this.app, () => runner.cancel()); this.batchProgress = progress; progress.open();
			const report = await runner.run(plan, state => progress?.update(`${state.cancelling ? '正在取消，等待在途操作结束；' : ''}笔记 ${state.processedNotes}/${state.totalNotes}，引用 ${state.processedReferences}/${state.totalReferences}；成功 ${state.success}，失败 ${state.failed}，去重 ${state.deduped}，取消 ${state.cancelled}`), true);
			// 只有存在失败、取消或需关注项时才弹报告；全部成功只用 Notice 汇总。
			const needsReport = report.failed > 0 || report.failedNotes > 0 || report.cancelled > 0 || report.failures.length > 0
				|| report.uncommittedCount > 0 || report.backupWarningCount > 0;
			if (needsReport) showBatchReport(this.app, formatBatchReport(report));
			new Notice(`${direction === 'upload' ? '批量附件同步' : '批量下载'}完成：成功改链 ${report.success}，失败 ${report.failed}，取消 ${report.cancelled}`);
		} catch (error) { new Notice(`批量操作失败：${getErrorMessage(error)}`); }
		finally { progress?.finish(); this.batchProgress = null; this.activeBatch = null; this.batchPending = false; }
	}

	// ---------------------------------------------------------------------
	// 编辑器 / 菜单动作
	// ---------------------------------------------------------------------

	/** 依次上传拖拽 / 粘贴的文件，并把链接插入光标处 */
	private async uploadFilesIntoEditor(files: File[], editor: Editor, info: EditorInfo): Promise<void> {
		const note = info.file;
		if (!note) { new Notice('未找到当前文件'); return; }
		if (this.isExcludedEditor(info, editor)) return;
		const uploadable = files.filter(file => this.isUploadableFile(file));
		if (!uploadable.length) return;
		try {
			const service = await this.syncService();
			const generation = this.credentialGeneration;
			await this.transaction().withLock(note, async () => {
				const snapshot = await this.transaction().snapshot(note, this.binding(editor, info));
				if (shouldExcludeNote(this.app, note, service.settings, snapshot.text).excluded) return;
				const cursor = editor.posToOffset(editor.getCursor());
				const replacements: string[] = [];
				for (const file of uploadable) {
					try {
						const result = await service.uploadAsset(file, note, new TransferStatistics());
						replacements.push(buildRemoteAttachmentLink({ raw: '', path: '', alt: file.name, isImage: file.type.startsWith('image/'), isExternal: false }, { name: file.name, extension: file.name.split('.').pop() ?? '' }, result));
					} catch (error) { new Notice('文件上传失败：' + getErrorMessage(error)); }
				}
				if (replacements.length) {
					await this.transaction().commit(snapshot, [{ start: cursor, end: cursor, expectedRaw: '', text: replacements.join('\n') }], () => this.assertOperationActive(generation), () => { if (info.file?.path !== note.path) throw new Error('编辑器已切换文件'); });
					new Notice(`${uploadable[0].type.startsWith('image/') ? '图片' : '文件'}上传成功！`);
				}
			});
		} catch (error) { new Notice('文件上传失败：' + getErrorMessage(error)); }
	}
	private async uploadSelectedLinks(editor: Editor, info: EditorInfo, selection: string, _links: AttachmentLink[]): Promise<void> {
		const note = info.file;
		if (!note) { new Notice('未找到当前笔记'); return; }
		if (this.isExcludedEditor(info, editor)) { new Notice('该笔记被排除规则跳过'); return; }
		if (!await this.tryEnsureUploader()) return;
		const from = editor.getCursor('from'), to = editor.getCursor('to');
		const start = editor.posToOffset(from), end = editor.posToOffset(to);
		try {
			const service = await this.syncService();
			if (!await this.confirmPermanent(service.settings)) return;
			const result = await service.run(note, { includeExternalImages: false, binding: this.binding(editor, info), permanentConfirmed: true,
				range: { start, end, text: selection, guard: () => {
					if (info.file?.path !== note.path || editor.getSelection() !== selection || editor.posToOffset(editor.getCursor('from')) !== start || editor.posToOffset(editor.getCursor('to')) !== end) throw new Error('选区已变化，保留原文');
				} } });
			if (result.uploadedCount) new Notice(`成功上传 ${result.uploadedCount} 个附件到 COS${result.failedCount > 0 ? `，${result.failedCount} 个失败` : ''}`);
			else if (result.failedCount) new Notice(`附件上传失败，共 ${result.failedCount} 个`);
			this.notifyCleanup(result);
		} catch (error) { new Notice(`上传处理失败: ${getErrorMessage(error)}`); }
	}

	private async syncNoteFromMenu(note: TFile): Promise<void> {
		if (!await this.tryEnsureUploader()) return;
		try {
			await this.syncNoteAttachments(note);
		} catch (error) {
			new Notice(`上传处理失败: ${getErrorMessage(error)}`);
			console.error('Upload error:', error);
		}
	}

	/** 重新签名笔记内所有图片链接，刷新有效期 */
	private async refreshNoteImageExpiry(note: TFile): Promise<void> {
		const uploader = await this.tryEnsureUploader();
		if (!uploader) return;
		const generation = this.credentialGeneration;

		try {
			const transaction = this.transaction();
			await transaction.withLock(note, async () => {
				this.assertOperationActive(generation);
				const snapshot = await transaction.snapshot(note);
				const links = extractAttachmentLinks(snapshot.text).filter(link => link.isImage && link.isExternal && uploader.isCosUrl(link.path));
				if (!links.length) { new Notice('未找到图片链接'); return; }
				const replacements: Replacement[] = [];
				for (const link of links) {
					try {
						this.assertOperationActive(generation);
						const fullKey = uploader.getObjectKeyFromUrl(link.path);
						if (!fullKey) throw new Error('无法解析 COS 对象路径');
						const signedUrl = await uploader.signObjectUrl(fullKey);
						if (!link.destination) throw new Error('图片链接无法按位置替换');
						replacements.push({ ...link.destination, expectedRaw: snapshot.text.slice(link.destination.start, link.destination.end), text: signedUrl });
					} catch (error) { new Notice(`刷新图片 ${uploader.getObjectKeyFromUrl(link.path) ?? '未知对象'} 失败: ${getErrorMessage(error)}`); }
				}
				if (await transaction.commit(snapshot, replacements, () => this.assertOperationActive(generation))) new Notice('所有图片链接有效期已刷新');
			});
		} catch (error) {
			new Notice(`处理失败: ${getErrorMessage(error)}`);
			console.error('Process error:', error);
		}
	}

	// ---------------------------------------------------------------------
	// 文件判定
	// ---------------------------------------------------------------------

	private getAllowedFileExtensions(): string[] {
		return this.settings.allowedFileExtensions
			.split(',')
			.map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
			.filter((ext) => ext.length > 0);
	}

	/** 是否启用且允许上传该非图片文件 */
	private isAllowedFile(file: File): boolean {
		if (!this.settings.enableFileUpload) return false;
		const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
		return this.getAllowedFileExtensions().includes(extension);
	}

	/** 图片，或已启用且在白名单内的文件 */
	private isUploadableFile(file: File): boolean {
		return file.name.split('.').pop()?.toLowerCase() !== 'md' && (file.type.startsWith('image/') || this.isAllowedFile(file));
	}

	private isUploadableAttachment(file: TFile): boolean { return isUploadableAttachment(file, this.settings); }

	/** 将笔记中的链接路径解析为库内文件 */
	private findAttachmentFile(linkPath: string, source: TFile, syntax?: 'wiki' | 'markdown'): TFile | null { return resolveLocalAttachment(this.app, linkPath, source, syntax); }
	private notifyCleanup(result: NoteResult): void {
		for (const failure of result.failures.filter(x => x.stage === 'delete')) new Notice(`${failure.raw}: ${failure.reason}`);
	}
	private cosKeys(text: string): Set<string> {
		const keys = new Set<string>();
		for (const link of extractAttachmentLinks(text).filter(item => item.isExternal && item.isImage)) {
			const key = parseConfiguredCosUrl(link.path, this.settings)?.key ?? this.uploader?.getObjectKeyFromUrl(link.path);
			if (key) keys.add(key);
		}
		return keys;
	}
	private async handleRemovedCosLinks(note: TFile, previous: string, next: string): Promise<void> {
	if (this.suppressedRemoteDeletionNotes.has(note.path) || !this.settings.autoRecycleCos || !this.settings.recycleOnLinkRemoval) return;
	const prior = this.pendingRemoteDeletionChecks.get(note.path);
	if (prior) {
		window.clearTimeout(prior.timer);
		prior.next = next;
		prior.timer = window.setTimeout(() => void this.flushRemovedCosLinks(note), this.settings.recycleDelaySeconds * 1000);
		return;
	}
	const pending = { previous, next, timer: 0 };
	pending.timer = window.setTimeout(() => void this.flushRemovedCosLinks(note), this.settings.recycleDelaySeconds * 1000);
	this.pendingRemoteDeletionChecks.set(note.path, pending);
	}
	private async flushRemovedCosLinks(note: TFile): Promise<void> {
	const pending = this.pendingRemoteDeletionChecks.get(note.path);
	if (!pending) return;
	this.pendingRemoteDeletionChecks.delete(note.path);
	if (this.suppressedRemoteDeletionNotes.has(note.path) || !this.settings.autoRecycleCos || !this.settings.recycleOnLinkRemoval) return;
	const oldKeys = this.cosKeys(pending.previous), newKeys = this.cosKeys(pending.next);
	const removed = [...oldKeys].filter(key => !newKeys.has(key));
	if (removed.length) await this.deleteRemoteObjects(removed, 0);
	}
	private async handleDeletedNote(file: TFile): Promise<void> {
		if (file.extension.toLowerCase() !== 'md') return;
		const text = this.noteSnapshots.get(file.path);
		this.noteSnapshots.delete(file.path);
		if (!text || !this.settings.autoRecycleCos || !this.settings.recycleOnNoteDelete) return;
		const keys = [...this.cosKeys(text)];
		if (keys.length) await this.deleteRemoteObjects(keys);
	}
	private async deleteRemoteObjects(keys: string[], gracePeriodMs = this.settings.recycleDelaySeconds * 1000): Promise<void> {
		if (!this.cleanupCoordinator) return;
		const review = await this.cleanupCoordinator.review(keys);
		if (!review.complete) { new Notice('COS 清理扫描不完整或配置已变化，已保留对象'); return; }
		const approvedShared: string[] = [];
		for (const key of review.shared) {
			const references = review.references.get(key) ?? [];
			const confirmed = await confirmSharedImage(this.app, { state: 'complete', recycle: 'native-verified', vaultName: this.app.vault.getName(), bucket: this.settings.bucket, key, references });
			if (confirmed) approvedShared.push(key);
		}
		const result = await this.cleanupCoordinator.archive(keys, approvedShared, gracePeriodMs);
		if (!result.complete) { new Notice('COS 清理扫描不完整或配置已变化，已保留对象'); return; }
		if (result.archived.length) new Notice(`已将 ${result.archived.length} 个 COS 对象移入原生回收站${result.shared.length ? `，${result.shared.length} 个共享对象已保留` : ''}`);
		else if (result.shared.length) new Notice(`COS 对象仍被当前库引用，已保留 ${result.shared.length} 个`);
	}
	private async syncNoteAttachments(note: TFile, notify = true, aggregate?: TransferStatistics): Promise<SyncStats> {
		const service = await this.syncService();
		const text = service.settings.excludedTags.trim() ? (await this.transaction().snapshot(note)).text : undefined;
		if (shouldExcludeNote(this.app, note, service.settings, text).excluded) { if (notify) new Notice('该笔记被排除规则跳过'); return { ...new TransferStatistics().snapshot(), failedCount: 0 }; }
		if (!await this.confirmPermanent(service.settings)) return { ...new TransferStatistics().snapshot(), failedCount: 0 };
		const result = await service.run(note, { includeExternalImages: true, statistics: aggregate, permanentConfirmed: true });
		if (notify) {
			if (result.uploadedCount) new Notice(`成功同步 ${result.uploadedCount} 个附件到 COS${result.failedCount > 0 ? `，${result.failedCount} 个失败` : ''}`);
			else new Notice(result.failedCount > 0 ? `未能同步附件，${result.failedCount} 个链接失败或不受支持` : '未找到可同步的本地附件或外链图片');
			this.notifyCleanup(result);
		}
		return result;
	}
	private async downloadCosAttachmentsInNote(note: TFile): Promise<{ downloadedCount: number; failedCount: number }> {
		this.suppressedRemoteDeletionNotes.add(note.path);
		try {
			const result = await (await this.syncService()).run(note, { direction: 'download' });
			return { downloadedCount: result.downloadedCount, failedCount: result.failedCount };
		} finally { this.suppressedRemoteDeletionNotes.delete(note.path); }
	}
	private async safelyDeleteLocalAttachment(file: TFile): Promise<void> {
		if (file.extension.toLowerCase() === 'md') console.warn('安全保护拦截：禁止删除 Markdown 文件:', file.path);
		// 无已提交引用和原字节证明的旧调用不具备删除资格。
	}

	/**
	 * 新附件出现后延迟检查：Obsidian 先创建文件、稍后才写入笔记链接，
	 * 因此最多重试几次等待链接出现，再自动上传。
	 */
	private scheduleAutoUpload(file: TFile, attempt = 0, originalNote?: TFile): void {
		for (const [path, until] of this.downloadPaths) if (until < Date.now()) this.downloadPaths.delete(path);
		if (this.downloadPaths.has(file.path)) return;
		if (this.isLocked() && !this.settings.manualUploadMode && this.isUploadableAttachment(file)) {
			const note = this.app.workspace.getActiveFile();
			if (note?.extension === 'md') this.pendingLockedUploads.set(file.path, note.path);
			return;
		}
		if (
			this.settings.manualUploadMode ||
			!this.uploader ||
			!this.isUploadableAttachment(file)
		) {
			return;
		}

		const note = originalNote ?? this.app.workspace.getActiveFile();
		if (!note || note.extension.toLowerCase() !== 'md') return;
		const existing = this.pendingAutoUploads.get(file.path);
		if (existing !== undefined) window.clearTimeout(existing);

		const timer = window.setTimeout(() => {
			void this.runAutoUpload(file, attempt, note);
		}, AUTO_UPLOAD_DELAY_MS);
		this.pendingAutoUploads.set(file.path, timer);
	}

	private async runAutoUpload(file: TFile, attempt: number, originalNote?: TFile): Promise<void> {
		this.pendingAutoUploads.delete(file.path);

		if (this.isLocked() || this.unloaded || this.settings.manualUploadMode) return;
		const note = originalNote ?? this.app.workspace.getActiveFile();
		if (!note || note.extension !== 'md') return;

		try {
			const content = await this.app.vault.read(note);
			const link = extractAttachmentLinks(content).find(
				(candidate) =>
					!candidate.isExternal &&
					this.findAttachmentFile(candidate.path, note, candidate.syntax)?.path ===
					file.path,
			);

			if (link) {
				if (shouldExcludeNote(this.app, note, this.settings, content).excluded) return;
				const service = await this.syncService();
				if (service.settings.deleteLocalAfterUpload && service.settings.deleteMode === 'permanent') {
					if (!this.permanentModeConfirmed && !await this.confirmPermanent(service.settings)) return;
					new Notice('本次自动上传按永久删除策略执行；仅清理已校验且已改链、没有剩余引用的源文件');
				}
				const result = await service.run(note, { sourcePath: file.path, permanentConfirmed: true });
				if (result.uploadedCount > 0) new Notice(`已自动上传附件：${file.name}`);
				this.notifyCleanup(result); return;
			}
		} catch (error) {
			console.error(`自动上传附件失败: ${file.path}`, error);
			return;
		}

		if (attempt < AUTO_UPLOAD_MAX_RETRIES) {
			this.scheduleAutoUpload(file, attempt + 1, note);
		}
	}
}
