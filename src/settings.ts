import { App, Notice, PluginSettingTab, Setting, debounce } from 'obsidian';
import { addCleanupAction, type CleanupBackend } from './cleanup-ui';
import type TencentCosPlugin from './main';
import type { TencentCosSettings } from './types';
import { confirmOperation } from './modal';
import { buildPublicUrl, validateCustomDomain } from './domain-policy';

/** 设置中类型为 string 的字段 */
type StringSettingKey = {
	[K in keyof TencentCosSettings]: TencentCosSettings[K] extends string
	? K
	: never;
}[keyof TencentCosSettings];

/** 设置中类型为 boolean 的字段 */
type BooleanSettingKey = {
	[K in keyof TencentCosSettings]: TencentCosSettings[K] extends boolean
	? K
	: never;
}[keyof TencentCosSettings];

interface TextSettingOptions {
	key: StringSettingKey;
	name: string;
	desc: string;
	placeholder: string;
	/** 写入设置前的规范化，默认 `trim()` */
	normalize?: (value: string) => string;
	/** 修改后是否（防抖）重建上传器，凭据类字段需要 */
	reinitUploader?: boolean;
	multiline?: boolean;
}

interface ToggleSettingOptions {
	key: BooleanSettingKey;
	name: string;
	desc: string;
	/** 开启时弹出的提示 */
	enabledNotice?: string;
}

const REGIONS: ReadonlyArray<readonly [value: string, label: string]> = [
	['ap-beijing-1', '北京一区（ap-beijing-1）'],
	['ap-beijing', '北京（ap-beijing）'],
	['ap-nanjing', '南京（ap-nanjing）'],
	['ap-shanghai', '上海（ap-shanghai）'],
	['ap-guangzhou', '广州（ap-guangzhou）'],
	['ap-chengdu', '成都（ap-chengdu）'],
	['ap-chongqing', '重庆（ap-chongqing）'],
	['ap-shenzhen-fsi', '深圳金融（ap-shenzhen-fsi）'],
	['ap-shanghai-fsi', '上海金融（ap-shanghai-fsi）'],
	['ap-beijing-fsi', '北京金融（ap-beijing-fsi）'],
	['ap-hongkong', '香港（ap-hongkong）'],
	['ap-singapore', '新加坡（ap-singapore）'],
	['ap-jakarta', '雅加达（ap-jakarta）'],
	['ap-seoul', '首尔（ap-seoul）'],
	['ap-bangkok', '曼谷（ap-bangkok）'],
	['ap-tokyo', '东京（ap-tokyo）'],
	['ap-mumbai', '孟买（ap-mumbai）'],
	['me-saudi-arabia', '沙特阿拉伯（me-saudi-arabia）'],
	['na-siliconvalley', '硅谷（na-siliconvalley）'],
	['na-ashburn', '弗吉尼亚（na-ashburn）'],
	['sa-saopaulo', '圣保罗（sa-saopaulo）'],
	['eu-frankfurt', '法兰克福（eu-frankfurt）'],
];

const SECONDS_PER_DAY = 24 * 60 * 60;

const EXPIRATION_OPTIONS: ReadonlyArray<readonly [days: number, label: string]> =
	[
		[1 * 30, '1个月'],
		[6 * 30, '半年'],
		[12 * 30, '1年'],
		[36 * 30, '3年'],
		[60 * 30, '5年'],
		[20 * 365, '20年'],
		[50 * 365, '50年'],
		[100 * 365, '永久'],
	];

/** 凭据变更后重建上传器的防抖时间 */
const REINIT_DEBOUNCE_MS = 2000;

type PillTone = 'ok' | 'warn' | 'muted';

type SettingsTabId = 'connection' | 'upload' | 'naming' | 'cleanup' | 'batch' | 'dedupe' | 'backup' | 'security' | 'check';

/** 页签短标签；面板内仍显示完整分组标题与说明。 */
const TAB_LABELS: Record<SettingsTabId, string> = {
	connection: '连接',
	upload: '上传',
	naming: '命名与图片',
	cleanup: '本地清理',
	batch: '批量与排除',
	dedupe: '去重',
	backup: '备份',
	security: '密钥安全',
	check: '连接测试',
};

/** 设置页：顶部页签切换 9 个分组，每个页签只显示一个分组；面板全部渲染，切换不丢失未保存输入。 */
export class TencentCosSettingTab extends PluginSettingTab {
	private readonly reinitUploader: () => void;
	private activeTab: SettingsTabId = 'connection';
	private tabBarEl: HTMLElement | null = null;
	private readonly tabRefs = new Map<SettingsTabId, { tab: HTMLElement; panel: HTMLElement }>();

	constructor(
		app: App,
		private readonly plugin: TencentCosPlugin,
	) {
		super(app, plugin);
		this.reinitUploader = debounce(
			() => {
				void this.plugin.initUploader();
			},
			REINIT_DEBOUNCE_MS,
			true,
		);
	}

	override display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass('tencent-cos-settings');
		containerEl.scrollTop = 0;
		this.tabRefs.clear();

		const tabBar = containerEl.createDiv('cos-tabs');
		tabBar.setAttr('role', 'tablist');
		tabBar.setAttr('aria-label', '设置分组');
		this.tabBarEl = tabBar;

		const connection = this.addGroup(containerEl, 'connection', '连接与存储',
			'主存储桶、访问域名与链接有效期。');
		this.addTextSetting(connection, {
			key: 'secretId',
			name: 'Secret Id',
			desc: '腾讯云 API 密钥 Secret Id',
			placeholder: '输入 Secret Id',
			reinitUploader: true,
		});
		this.addTextSetting(connection, {
			key: 'secretKey',
			name: 'Secret Key',
			desc: '未开启加密时以明文保存在 data.json；开启加密后输入框不回填会话密钥。',
			placeholder: '输入 Secret Key',
			reinitUploader: true,
		});
		this.addTextSetting(connection, {
			key: 'bucket',
			name: 'Bucket',
			desc: 'COS 存储桶名称，例如 my-bucket-1250000000。',
			placeholder: '例如：my-bucket-1250000000',
			reinitUploader: true,
		});
		this.addRegionSetting(connection);
		this.addTextSetting(connection, {
			key: 'customDomain',
			name: '自定义域名',
			desc: '可选。只填写 origin，必须带协议（例如 https://img.example.com，可用 http://）；其它 CDN 域名需开启“允许自定义 CDN 域名”。',
			placeholder: '例如：https://img.example.com',
			normalize: (value) => value.trim(),
		});
		this.addToggleSetting(connection, {
			key: 'allowCustomCdnDomain',
			name: '允许自定义 CDN 域名',
			desc: '风险：仅授权你控制且正确回源的完整 origin。私有链接可用性取决于 CDN 签名透传配置；不会向 CDN 发送 Authorization。',
		});
		this.addTextSetting(connection, {
			key: 'prefix',
			name: '存储路径前缀',
			desc: '文件在 COS 中的存储路径前缀，例如 images。',
			placeholder: '例如：images',
			normalize: (value) => value.trim().replace(/^\/+|\/+$/g, ''),
		});
		this.addExpirationSetting(connection);
		this.addToggleSetting(connection, {
			key: 'publicRead',
			name: '公有读存储桶',
			desc: '开启后使用无签名的干净 URL（需在 COS 控制台将存储桶设为公有读）；关闭则使用带签名的临时 URL，更安全但更长。',
			enabledNotice: '已开启公有读模式，请确保COS存储桶已设置为公有读权限',
		});
		this.addPreviewLinkSetting(connection);

		const upload = this.addGroup(containerEl, 'upload', '上传行为',
			'控制何时自动上传，以及允许上传和校验的文件类型。');
		this.addToggleSetting(upload, {
			key: 'manualUploadMode',
			name: '手动上传模式',
			desc: '开启后，拖拽和粘贴只由 Obsidian 保存为本地附件；选中一个或多个本地链接后右键“上传附件到 COS”即可按需上传。',
		});
		this.addToggleSetting(upload, {
			key: 'enableFileUpload',
			name: '启用多格式文件上传',
			desc: '开启后，拖拽或粘贴非图片文件（如 PDF、MP3 等）时也会自动上传到 COS。',
			enabledNotice: '已开启多格式文件上传',
		});
		this.addTextSetting(upload, {
			key: 'allowedFileExtensions',
			name: '允许的文件类型',
			desc: '非图片文件允许上传的扩展名，用英文逗号分隔。',
			placeholder: 'pdf,mp3,mp4,wav,doc,docx,zip,mov,webm',
			normalize: (value) => value,
			multiline: true,
		});
		this.addToggleSetting(upload, {
			key: 'verifyAfterUpload',
			name: '上传与下载完整性校验',
			desc: '默认开启：上传后 HEAD 校验长度与 MD5，必要时完整回读；下载验证通过后才写文件。会增加对象读取请求和内存开销。',
		});

		const naming = this.addGroup(containerEl, 'naming', '命名与图片处理',
			'自定义对象命名规则；图片压缩、转 WebP 与水印在最终尺寸上处理。');
		this.addToggleSetting(naming, {
			key: 'enableCustomNaming',
			name: '启用规则图片命名',
			desc: '按“上传命名模板”生成文件名与子目录；关闭则继续使用时间戳命名。',
			enabledNotice: '已开启规则图片命名',
		});
		this.addTextSetting(naming, {
			key: 'namingPattern',
			name: '上传命名模板',
			desc: '支持子目录和变量：{year}、{month}/{mon}、{day}、{timestamp}、{notename}、{counter}、{random}、{filename}（含扩展名）、{basename}、{ext}、{folder}、{vault}、{hash}、{hash8}。例如：{year}/{mon}/{day}/{filename} 或 {notename}-{counter}{ext}。',
			placeholder: '{notename}-{timestamp}-{counter}',
		});
		this.addToggleSetting(naming, {
			key: 'compressImages',
			name: '压缩图片',
			desc: 'JPEG/WebP 使用质量参数；PNG 无有损质量设置。GIF/SVG/TIFF 原样通过。',
		});
		this.addToggleSetting(naming, {
			key: 'convertToWebp',
			name: '转换 WebP',
			desc: '处理后的字节用于命名、去重与主备上传；动画 WebP/AVIF 处理会静态化，关闭图片处理可保留动画。失败回退原图并提示。',
		});
		this.addNumberSetting(naming, 'imageQuality', '图片质量', 1, 100, true);
		this.addNumberSetting(naming, 'maxImageWidth', '最大图片宽度', 0, Number.MAX_SAFE_INTEGER, true);
		this.addNumberSetting(naming, 'maxImageHeight', '最大图片高度', 0, Number.MAX_SAFE_INTEGER, true);
		this.addToggleSetting(naming, {
			key: 'watermarkEnabled',
			name: '文字水印',
			desc: '在最终尺寸上绘制；空白文字不启用水印。',
		});
		this.addTextSetting(naming, {
			key: 'watermarkText',
			name: '水印文字',
			desc: '四角白字与暗色阴影，字号随图片尺寸调整。',
			placeholder: '',
		});
		this.addNumberSetting(naming, 'watermarkOpacity', '水印透明度', 0, 1, false);
		new Setting(naming).setName('水印位置').addDropdown((dropdown) => {
			for (const [value, label] of [['top-left', '左上'], ['top-right', '右上'], ['bottom-left', '左下'], ['bottom-right', '右下']]) dropdown.addOption(value, label);
			dropdown.setValue(this.plugin.settings.watermarkPosition).onChange(async (value) => {
				if (!['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(value)) return;
				this.plugin.settings.watermarkPosition = value as TencentCosSettings['watermarkPosition']; await this.plugin.saveSettings();
			});
		});

		const cleanup = this.addGroup(containerEl, 'cleanup', '本地文件清理',
			'仅清理已校验、已改链且全库无剩余引用的源文件；Markdown 永不删除。');
		this.addToggleSetting(cleanup, {
			key: 'deleteLocalAfterUpload',
			name: '上传后删除本地附件',
			desc: '本地图片或附件成功上传至 COS 并在笔记中替换为远程链接后，按下方删除方式清理；未校验、未落盘或仍被引用时保留。',
			enabledNotice: '已开启：上传成功后将安全删除本地附件',
		});
		new Setting(cleanup).setName('本地删除方式').setDesc('总开关由“上传后删除本地附件”控制。')
			.addDropdown(dropdown => dropdown.addOption('trash', '移入回收站').addOption('permanent', '永久删除（不可恢复）').setValue(this.plugin.settings.deleteMode).onChange(async value => {
				if (value !== 'trash' && value !== 'permanent') return;
				if (value === 'permanent' && this.plugin.settings.deleteMode !== value && !await confirmOperation(this.app, '永久删除本地附件', '永久删除不可恢复。执行前仍会检查校验结果、笔记落盘、源字节与全库引用。确认切换？')) { dropdown.setValue(this.plugin.settings.deleteMode); return; }
				this.plugin.settings.deleteMode = value; await this.plugin.saveSettings();
			}));


		const cloudRecycle = cleanup.createDiv('cos-subgroup');
		cloudRecycle.createDiv({ cls: 'cos-subgroup-title', text: '云端回收' });
		cloudRecycle.createEl('p', { cls: 'cos-subgroup-desc', text: '云端对象只进入腾讯云 COS 原生回收站，不执行直接永久删除；备份桶始终保留。' });
		this.addToggleSetting(cloudRecycle, {
			key: 'autoRecycleCos',
			name: '启用云端自动回收',
			desc: '开启后，链接移除或笔记删除触发安全扫描；只有版本校验、引用检查和原生回收站保护均通过时才进入等待。',
		});
		this.addToggleSetting(cloudRecycle, {
			key: 'recycleOnLinkRemoval',
			name: '链接移除后回收',
			desc: '笔记中的远程链接被移除后参与扫描；共享图片会逐张显示可打开的引用笔记并要求确认。',
		});
		this.addToggleSetting(cloudRecycle, {
			key: 'recycleOnNoteDelete',
			name: '笔记删除后回收',
			desc: '笔记删除后参与扫描；扫描只针对当前库，其他库或网站的引用不会被假设为不存在。',
		});
		this.addNumberSetting(cloudRecycle, 'recycleDelaySeconds', '回收等待时间（秒）', 0, 86400, true);
		addCleanupAction(this.app, cloudRecycle, (this.plugin as TencentCosPlugin & { cleanupBackend?: CleanupBackend }).cleanupBackend);
		new Setting(cloudRecycle).setName('腾讯云回收站管理').setDesc('在腾讯云控制台查看、恢复或手工清理主桶回收站对象；插件不会直接永久删除云端对象。')
			.addButton(button => button.setButtonText('打开控制台').onClick(() => {
				if (typeof window !== 'undefined') window.open('https://console.cloud.tencent.com/cos', '_blank', 'noopener,noreferrer');
			}));
		new Setting(cloudRecycle).setName('恢复与手工清理指引').setDesc('误回收时先在 COS 控制台回收站恢复；确认无误后再由控制台执行手工清理。插件只负责扫描、显示保护原因和提交回收站操作。');

		const batch = this.addGroup(containerEl, 'batch', '批量与排除规则',
			'批量任务的并发数，以及不参与上传的文件夹和标签。');
		this.addNumberSetting(batch, 'batchConcurrency', '批量并发数', 1, 8, true);
		this.addTextSetting(batch, {
			key: 'excludedFolders',
			name: '排除文件夹',
			desc: '每行一条；支持 * 与整段 **；Archive 不匹配 Archives。仅影响上传。',
			placeholder: 'Archive\n**/draft',
			multiline: true,
			normalize: value => value,
		});
		this.addTextSetting(batch, {
			key: 'excludedTags',
			name: '排除标签',
			desc: '逗号或换行分隔，忽略大小写；project 匹配 project/foo。仅影响上传。',
			placeholder: '#private, draft',
			multiline: true,
			normalize: value => value,
		});

		const dedupe = this.addGroup(containerEl, 'dedupe', '内容去重',
			'基于 MD5 的去重索引；命中后仍会在线校验对象。');
		this.addToggleSetting(dedupe, {
			key: 'dedupeByHash',
			name: '按 MD5 去重',
			desc: '默认开启：索引有效期 24 小时，命中始终在线校验。缺少 ListBucket 时仅覆盖已知索引；跨设备新增对象可能延迟发现。',
		});
		new Setting(dedupe).setName('重建去重索引').setDesc('分页扫描当前主备桶的前缀，不上传或删除对象。').addButton((button) => button.setButtonText('重建索引').onClick(async () => {
			button.setDisabled(true);
			try { await this.plugin.rebuildDedupeIndex(); new Notice('去重索引扫描结束；权限不足或不完整时请参见提示'); }
			catch (error) { new Notice(error instanceof Error ? error.message : '索引重建失败'); }
			finally { button.setDisabled(false); }
		}));

		const backup = this.addGroup(containerEl, 'backup', '备份桶',
			'主桶成功后上传相同字节并检查补传；笔记始终引用主桶。');
		this.addToggleSetting(backup, {
			key: 'enableBackupBucket',
			name: '启用备份桶',
			desc: '主桶去重命中也检查并补传备份。',
		});
		for (const [key, name] of [['backupBucket', '备份 Bucket'], ['backupRegion', '备份 Region'], ['backupPrefix', '备份路径前缀'], ['backupCustomDomain', '备份自定义域名'], ['backupSecretId', '备份 Secret Id'], ['backupSecretKey', '备份 Secret Key']] as const) {
			if (this.plugin.settings.encryptSecretKey && key.startsWith('backupSecret')) continue;
			this.addTextSetting(backup, { key, name, desc: key === 'backupSecretKey' || key === 'backupSecretId' ? '两项均空时复用主桶凭据；独立账号必须成对填写。加密时使用下方保存密文入口。' : '备份使用独立目标与去重索引；路径不包含主桶前缀。', placeholder: '' });
		}
		if (this.plugin.settings.encryptSecretKey) {
			let pendingId = this.plugin.settings.backupSecretId, pendingKey = '';
			new Setting(backup).setName('备份 Secret Id').setDesc('与新备份密钥一起提交；两项留空恢复复用主账号。')
				.addText(text => text.setValue(pendingId).onChange(value => { pendingId = value; }));
			new Setting(backup).setName('备份 Secret Key').setDesc('验证主密码、加密及保存成功后统一切换备份账号。')
				.addText(text => { text.inputEl.type = 'password'; text.onChange(value => { pendingKey = value; }); })
				.addButton(button => button.setButtonText('保存备份账号').onClick(async () => {
					button.setDisabled(true);
					try { await this.plugin.updateBackupCredentials(pendingId, pendingKey); pendingKey = ''; this.display(); }
					catch (error) { new Notice(error instanceof Error ? error.message : '备份账号保存失败'); }
					finally { button.setDisabled(false); }
				}));
		}
		new Setting(backup).setName('备份失败策略').setDesc('warn：改为主桶链接并提示；abort：保留原文和本地文件。warn 后需按失败 key 单独补备份，重跑批量不会修复已有远程链接。').addDropdown((dropdown) => dropdown
			.addOption('warn', '警告并继续').addOption('abort', '中止该资源').setValue(this.plugin.settings.backupFailurePolicy)
			.onChange(async (value) => { if (value !== 'warn' && value !== 'abort') return; this.plugin.settings.backupFailurePolicy = value; await this.plugin.saveSettings(); }));

		const security = this.addGroup(containerEl, 'security', '密钥安全',
			'主密码只用于本机加密保存 SecretKey；锁定状态下不会读取或保存明文密钥。');
		const encrypted = this.plugin.settings.encryptSecretKey;
		new Setting(security).setName('密钥加密存储').setDesc(encrypted ? '已开启。主密码仅用于本会话，锁定后需重新输入。' : '未开启：data.json 中的主桶及备份 SecretKey 为明文。')
			.addButton((button) => button.setButtonText(encrypted ? '修改主密码' : '设置主密码').onClick(async () => {
				try { await this.plugin.manageMasterPassword(encrypted ? 'change' : 'set'); this.display(); }
				catch (error) { new Notice(error instanceof Error ? error.message : '密码操作失败'); }
			}));
		if (encrypted) {
			new Setting(security).setName('会话密钥').setDesc('解锁后本次会话可直接使用主桶和独立备份账号；锁定后需重新输入主密码。').addButton((button) => button.setButtonText('解锁').onClick(async () => {
				button.setDisabled(true);
				try { await this.plugin.ensureUploader('手动解锁主桶和独立备份账号'); new Notice('COS 密钥已解锁'); }
				catch (error) { new Notice(error instanceof Error ? error.message : '解锁失败'); }
				finally { button.setDisabled(false); }
			})).addButton((button) => button.setButtonText('锁定').onClick(() => this.plugin.lockCredentials()));
			new Setting(security).setName('清除主密码').setDesc('验证当前主密码后，将主桶和备份密钥写回明文。')
				.addButton((button) => button.setButtonText('清除加密').onClick(async () => {
					try { await this.plugin.manageMasterPassword('clear'); this.display(); }
					catch (error) { new Notice(error instanceof Error ? error.message : '清除失败'); }
				}));
			let pending = '';
			new Setting(security).setName('更新主桶 SecretKey')
				.setDesc('输入新密钥后点击保存；需要再次验证当前主密码，不显示已有密钥。')
				.addText((text) => { text.inputEl.type = 'password'; text.onChange((value) => { pending = value; }); })
				.addButton((button) => button.setButtonText('保存密文').onClick(async () => {
					button.setDisabled(true);
					try { await this.plugin.updateSecret('primary', pending); pending = ''; this.display(); }
					catch (error) { new Notice(error instanceof Error ? error.message : '保存失败'); }
					finally { button.setDisabled(false); }
				}));
		}

		const check = this.addGroup(containerEl, 'check', '连接测试',
			'验证当前配置与权限（只读，不上传文件）。');
		this.addStatusRow(check);
		this.addTestConnectionSetting(check);
	}

	/** “连接测试”页签里的当前状态行：配置、上传模式、密钥与备份桶概览。 */
	private addStatusRow(container: HTMLElement): void {
		const s = this.plugin.settings;
		const configured = Boolean(s.secretId && (s.encryptSecretKey ? s.secretKeyEncrypted : s.secretKey) && s.bucket && s.region);
		const vaultState = this.plugin.credentialVault?.state;
		const keyText = !s.encryptSecretKey
			? '密钥：明文保存'
			: vaultState === 'unlocked' ? '密钥：已解锁' : '密钥：已锁定';
		const keyTone: PillTone = !s.encryptSecretKey ? 'warn' : vaultState === 'unlocked' ? 'ok' : 'muted';

		const row = container.createDiv({ cls: 'setting-item cos-status-row' });
		const info = row.createDiv('setting-item-info');
		info.createDiv({ cls: 'setting-item-name', text: '当前状态' });
		info.createDiv({ cls: 'setting-item-description', text: '配置、上传模式、密钥与备份桶概览。' });
		const control = row.createDiv('setting-item-control');
		const pills = control.createDiv('cos-pills');
		this.addPill(pills, configured ? '配置已就绪' : '待配置', configured ? 'ok' : 'warn');
		this.addPill(pills, s.manualUploadMode ? '上传模式：手动' : '上传模式：自动', 'muted');
		this.addPill(pills, keyText, keyTone);
		this.addPill(pills, s.enableBackupBucket ? '备份桶：已启用' : '备份桶：未启用', 'muted');
	}

	private addPill(parent: HTMLElement, text: string, tone: PillTone): void {
		parent.createEl('span', { cls: `cos-pill is-${tone}`, text });
	}

	private addGroup(root: HTMLElement, id: SettingsTabId, title: string, desc: string): HTMLElement {
		const active = id === this.activeTab;
		const tab = (this.tabBarEl ?? root).createEl('button', {
			cls: `cos-tab${active ? ' is-active' : ''}`,
			text: TAB_LABELS[id],
			attr: {
				type: 'button',
				role: 'tab',
				id: `cos-tab-${id}`,
				'aria-selected': active ? 'true' : 'false',
				'aria-controls': `cos-panel-${id}`,
				tabindex: active ? '0' : '-1',
			},
		});
		const section = root.createEl('section', {
			cls: `cos-tab-panel${active ? ' is-active' : ''}`,
			attr: { id: `cos-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `cos-tab-${id}` },
		});
		if (!active) section.setAttr('hidden', '');
		const head = section.createDiv('cos-card-head');
		head.createDiv({ cls: 'cos-card-title', text: title, attr: { id: `cos-card-${id}`, role: 'heading', 'aria-level': '3' } });
		head.createEl('p', { cls: 'cos-card-desc', text: desc });
		const body = section.createDiv('cos-card-body');
		this.tabRefs.set(id, { tab, panel: section });
		tab.addEventListener?.('click', () => this.selectTab(id));
		tab.addEventListener?.('keydown', (event: KeyboardEvent) => this.onTabKeydown(event, id));
		return body;
	}

	private selectTab(id: SettingsTabId): void {
		if (id === this.activeTab) return;
		this.activeTab = id;
		for (const [key, refs] of this.tabRefs) {
			const active = key === id;
			refs.tab.toggleClass('is-active', active);
			refs.tab.setAttr('aria-selected', active ? 'true' : 'false');
			refs.tab.setAttr('tabindex', active ? '0' : '-1');
			refs.panel.toggleClass('is-active', active);
			if (active) refs.panel.removeAttribute?.('hidden');
			else refs.panel.setAttr('hidden', '');
		}
		this.containerEl.scrollTop = 0;
	}

	private onTabKeydown(event: KeyboardEvent, id: SettingsTabId): void {
		if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
		const ids = [...this.tabRefs.keys()];
		const index = ids.indexOf(id);
		if (index < 0) return;
		event.preventDefault();
		let next = index;
		if (event.key === 'ArrowRight') next = (index + 1) % ids.length;
		else if (event.key === 'ArrowLeft') next = (index - 1 + ids.length) % ids.length;
		else if (event.key === 'Home') next = 0;
		else next = ids.length - 1;
		const target = ids[next];
		if (!target) return;
		this.selectTab(target);
		this.tabRefs.get(target)?.tab.focus?.();
	}

	private addPreviewLinkSetting(container: HTMLElement): void {
		new Setting(container).setName('测试链接').setDesc('仅预览示例链接结构，不发起上传或连接请求。')
			.addButton((button) => button.setButtonText('预览测试链接').onClick(() => {
				try { new Notice(buildPublicUrl(this.plugin.settings, '示例/hash8-test.png', (message) => new Notice(message))); }
				catch { new Notice('请先配置合法的 Bucket 和 Region'); }
			}));
	}

	private addTextSetting(container: HTMLElement, options: TextSettingOptions): void {
		const {
			key,
			name,
			desc,
			placeholder,
			normalize = (value: string) => value.trim(),
			reinitUploader = false,
			multiline = false,
		} = options;

		const onChange = async (value: string): Promise<void> => {
			const normalized = normalize(value);
			if ((key === 'secretKey' || key === 'backupSecretKey') && this.plugin.settings.encryptSecretKey) return;
			if (key === 'customDomain' || key === 'backupCustomDomain') {
				const target = key === 'backupCustomDomain' ? { bucket: this.plugin.settings.backupBucket, region: this.plugin.settings.backupRegion, allowCustomCdnDomain: this.plugin.settings.allowCustomCdnDomain, customDomain: normalized } : this.plugin.settings;
				const validation = validateCustomDomain(normalized, target);
				if (!validation.valid) { new Notice(validation.reason); return; }
				this.plugin.settings[key] = validation.origin ?? '';
			} else Object.assign(this.plugin.settings, { [key]: normalized });
			try {
				await this.plugin.saveSettings();
				if (reinitUploader) this.reinitUploader();
			} catch { new Notice('设置保存失败，已保留上一个有效配置'); }
		};

		const setting = new Setting(container)
			.setName(name)
			.setDesc(desc);
		if (multiline) {
			setting.addTextArea((text) =>
				text
					.setPlaceholder(placeholder)
					.setValue(this.plugin.settings[key])
					.onChange(onChange),
			);
		} else {
			setting.addText((text) => {
				const secret = key === 'secretKey' || key === 'backupSecretKey';
				if (secret) text.inputEl.type = 'password';
				text.setPlaceholder(placeholder).setValue(secret && this.plugin.settings.encryptSecretKey ? '' : this.plugin.settings[key]).onChange(onChange);
			});
		}
	}

	private addNumberSetting(container: HTMLElement, key: 'batchConcurrency' | 'imageQuality' | 'maxImageWidth' | 'maxImageHeight' | 'watermarkOpacity' | 'recycleDelaySeconds', name: string, min: number, max: number, integer: boolean): void {
		new Setting(container).setName(name).setDesc(key.startsWith('maxImage') ? '像素，0 表示不限；始终等比缩小，不放大。' : `范围 ${min}–${max}`)
			.addText((text) => text.setValue(String(this.plugin.settings[key])).onChange(async (raw) => {
				const value = Number(raw);
				if (!raw.trim() || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) { new Notice(`${name}请输入${min}–${max}范围内的${integer ? '整数' : '数值'}`); return; }
				this.plugin.settings[key] = value; await this.plugin.saveSettings();
			}));
	}

	private addToggleSetting(container: HTMLElement, options: ToggleSettingOptions): void {
		const { key, name, desc, enabledNotice } = options;
		new Setting(container)
			.setName(name)
			.setDesc(desc)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings[key])
					.onChange(async (value) => {
						this.plugin.settings[key] = value;
						await this.plugin.saveSettings();
						if (value && enabledNotice) new Notice(enabledNotice);
					}),
			);
	}

	private addRegionSetting(container: HTMLElement): void {
		new Setting(container)
			.setName('Region')
			.setDesc('存储桶所在地域')
			.addDropdown((dropdown) => {
				for (const [value, label] of REGIONS) {
					dropdown.addOption(value, label);
				}
				dropdown
					.setValue(this.plugin.settings.region)
					.onChange(async (value) => {
						this.plugin.settings.region = value.trim();
						await this.plugin.saveSettings();
					});
			});
	}

	private addExpirationSetting(container: HTMLElement): void {
		new Setting(container)
			.setName('图片有效期')
			.setDesc('设置图片链接的有效期')
			.addDropdown((dropdown) => {
				for (const [days, label] of EXPIRATION_OPTIONS) {
					dropdown.addOption(String(days * SECONDS_PER_DAY), label);
				}
				dropdown
					.setValue(String(this.plugin.settings.expiration))
					.onChange(async (value) => {
						const seconds = Number(value);
						if (!EXPIRATION_OPTIONS.some(([days]) => String(days * SECONDS_PER_DAY) === value)) {
							new Notice('请选择有效的时间选项');
							return;
						}
						this.plugin.settings.expiration = seconds;
						await this.plugin.saveSettings();
					});
			});
	}

	private isTesting = false;

	private async testConnection(button?: { setDisabled: (d: boolean) => unknown; setButtonText: (t: string) => unknown }, statusEl?: HTMLElement): Promise<void> {
		if (this.isTesting) return;
		this.isTesting = true;
		button?.setDisabled(true);
		button?.setButtonText('测试中...');
		const setStatus = (text: string, state: 'idle' | 'ok' | 'error' = 'idle'): void => {
			if (!statusEl) return;
			statusEl.textContent = text;
			statusEl.classList?.remove?.('is-ok', 'is-error');
			if (state !== 'idle') statusEl.classList?.add?.(state === 'ok' ? 'is-ok' : 'is-error');
		};
		setStatus('正在检查…');

		try {
			if (this.plugin.settings.encryptSecretKey) {
				await this.plugin.ensureUploader('检查 COS 权限');
			}
			let { uploader } = this.plugin;
			if (!uploader) {
				await this.plugin.initUploader({ silent: false });
				uploader = this.plugin.uploader;
			}
			if (!uploader) {
				new Notice('请先配置COS设置');
				setStatus('尚未配置：请先填写 Secret Id、Secret Key、Bucket 和 Region。', 'error');
				return;
			}
			if (typeof uploader.testCapabilities === 'function') {
				const capabilities = await uploader.testCapabilities();
				new Notice(capabilities.list === 'ok'
					? 'ListObjects 权限正常；上传与对象读取能力尚未验证'
					: capabilities.list === 'denied' ? '缺少 ListBucket/ListObjects 权限；上传未被禁用，对象读写能力尚未验证'
						: '暂时无法确认列举权限；对象读写能力尚未验证');
				setStatus(capabilities.list === 'ok'
					? 'ListObjects 权限正常；上传与对象读取能力尚未验证。'
					: capabilities.list === 'denied'
						? '缺少 ListBucket/ListObjects 权限；上传未被禁用，对象读写能力尚未验证。'
						: '暂时无法确认列举权限；对象读写能力尚未验证。',
				capabilities.list === 'ok' ? 'ok' : 'error');
				return;
			}
			const ok = await uploader.testConnection();
			new Notice(
				ok
					? 'COS连接测试成功！'
					: 'COS连接测试失败，请检查控制台日志',
			);
			setStatus(ok ? 'COS 连接测试成功，配置可用。' : 'COS 连接测试失败，请检查控制台日志与密钥权限。', ok ? 'ok' : 'error');
		} catch (error) {
			new Notice(error instanceof Error ? error.message : '权限检查失败');
			setStatus(error instanceof Error ? error.message : '权限检查失败', 'error');
		} finally {
			this.isTesting = false;
			button?.setDisabled(false);
			button?.setButtonText('测试连接');
		}
	}

	private addTestConnectionSetting(container: HTMLElement): void {
		new Setting(container)
			.setName('权限与连接检查')
			.setDesc('只读检查 ListObjects 权限，不验证上传权限；缺少 ListBucket 不会禁用上传。')
			.addButton((button) => {
				button.setButtonText('测试连接').onClick(() => {
					void this.testConnection(button, statusEl);
				});
			});
		const statusEl = container.createDiv({ cls: 'cos-inline-status', text: '尚未测试。' });
	}
}
