import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Notice, Setting, type FakeElement } from './mocks/obsidian';
import { TencentCosSettingTab } from '../src/settings';
import { DEFAULT_SETTINGS, type TencentCosSettings } from '../src/types';
import type TencentCosPlugin from '../src/main';

interface FakePlugin {
	settings: TencentCosSettings;
	uploader: unknown;
	saveSettings: ReturnType<typeof vi.fn>;
	initUploader: ReturnType<typeof vi.fn>;
}

function render(overrides: Partial<TencentCosSettings> = {}) {
	const plugin: FakePlugin = {
		settings: { ...DEFAULT_SETTINGS, ...overrides },
		uploader: null,
		saveSettings: vi.fn(() => Promise.resolve()),
		initUploader: vi.fn(() => Promise.resolve()),
	};
	const tab = new TencentCosSettingTab({} as never, plugin as unknown as TencentCosPlugin);
	tab.display();
	return { plugin, tab };
}

function setting(name: string): Setting {
	const found = Setting.instances.find((s) => s.name === name);
	if (!found) throw new Error(`未找到设置项: ${name}`);
	return found;
}

/** 取文本类设置项的输入组件（单行或多行） */
function input(name: string) {
	const s = setting(name);
	const component = s.text ?? s.textArea;
	if (!component) throw new Error(`${name} 不是文本设置项`);
	return component;
}

async function type(name: string, value: string): Promise<void> {
	await input(name).changeHandler?.(value);
}

beforeEach(() => {
	Setting.instances = [];
	Notice.reset();
});

describe('display', () => {
	it('disables remote cleanup without a safe backend', () => {
		render();
		expect(setting('清理云端孤立图片').button?.disabled).toBe(true);
	});
	it('按分组顺序渲染全部设置项（单页全展开，无折叠/隐藏）', () => {
		const { tab } = render();

		expect(Setting.instances.map((s) => s.name)).toEqual([
			'Secret Id',
			'Secret Key',
			'Bucket',
			'Region',
			'自定义域名',
			'允许自定义 CDN 域名',
			'存储路径前缀',
			'图片有效期',
			'公有读存储桶',
			'测试链接',
			'手动上传模式',
			'启用多格式文件上传',
			'允许的文件类型',
			'上传与下载完整性校验',
			'启用规则图片命名',
			'上传命名模板',
			'压缩图片',
			'转换 WebP',
			'图片质量',
			'最大图片宽度',
			'最大图片高度',
			'文字水印',
			'水印文字',
			'水印透明度',
			'水印位置',
			'上传后删除本地附件',
			'本地删除方式',
			'启用云端自动回收',
			'链接移除后回收',
			'笔记删除后回收',
			'回收等待时间（秒）',
			'清理云端孤立图片',
			'取消云端回收等待',
			'腾讯云回收站管理',
			'恢复与手工清理指引',
			'批量并发数',
			'排除文件夹',
			'排除标签',
			'按 MD5 去重',
			'重建去重索引',
			'启用备份桶',
			'备份 Bucket',
			'备份 Region',
			'备份路径前缀',
			'备份自定义域名',
			'备份 Secret Id',
			'备份 Secret Key',
			'备份失败策略',
			'密钥加密存储',
			'权限与连接检查',
		]);
		// 分组标题直接在页面内展示，全部控件和状态同页可见
		const root = tab.containerEl as unknown as FakeElement;
		expect(root.hasClass('tencent-cos-settings')).toBe(true);
		const titles = root.findAll((el) => el.hasClass('cos-card-title')).map((el) => el.textContent);
		expect(titles).toEqual(['连接与存储', '上传行为', '命名与图片处理', '本地文件清理', '批量与排除规则', '内容去重', '备份桶', '密钥安全', '连接测试']);
		expect(root.findAll((el) => el.hasClass('cos-card-head')).length).toBe(9);
		expect(root.findAll((el) => el.hasClass('cos-card-body')).length).toBe(9);
		expect(root.findAll((el) => el.hasClass('cos-pill')).map((el) => el.textContent)).toEqual(['待配置', '上传模式：自动', '密钥：明文保存', '备份桶：未启用']);
		// 9 个分组各对应一个页签：默认只显示第一个面板，其余面板 hidden 但控件已渲染
		const tabs = root.findAll((el) => el.hasClass('cos-tab'));
		expect(root.findAll((el) => el.hasClass('cos-tabs') && el.attrs.role === 'tablist')).toHaveLength(1);
		expect(tabs.map((el) => el.textContent)).toEqual(['连接', '上传', '命名与图片', '本地清理', '批量与排除', '去重', '备份', '密钥安全', '连接测试']);
		expect(tabs.map((el) => el.attrs.role)).toEqual(Array(9).fill('tab'));
		expect(tabs[0]?.hasClass('is-active')).toBe(true);
		expect(tabs[0]?.attrs['aria-selected']).toBe('true');
		expect(tabs.slice(1).every((el) => el.attrs['aria-selected'] === 'false')).toBe(true);
		const panels = root.findAll((el) => el.hasClass('cos-tab-panel'));
		expect(panels).toHaveLength(9);
		expect(panels.map((el) => el.hasAttribute('hidden'))).toEqual([false, true, true, true, true, true, true, true, true]);
		expect(panels[0]?.attrs.role).toBe('tabpanel');
		expect(tabs[0]?.attrs['aria-controls']).toBe(panels[0]?.attrs.id);
	});

	it('点击页签只切换当前分组面板，不重建控件', () => {
		const { tab } = render();
		const root = tab.containerEl as unknown as FakeElement;
		const tabs = root.findAll((el) => el.hasClass('cos-tab'));
		const panels = root.findAll((el) => el.hasClass('cos-tab-panel'));
		const settingCount = Setting.instances.length;

		tabs[4]?.click();

		expect(tabs.map((el) => el.hasClass('is-active'))).toEqual([false, false, false, false, true, false, false, false, false]);
		expect(tabs[4]?.attrs['aria-selected']).toBe('true');
		expect(tabs[0]?.attrs['aria-selected']).toBe('false');
		expect(panels.map((el) => el.hasAttribute('hidden'))).toEqual([true, true, true, true, false, true, true, true, true]);
		expect(panels[4]?.hasClass('is-active')).toBe(true);
		expect(Setting.instances.length).toBe(settingCount);

		// 键盘左右/首尾导航
		tabs[4]?.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
		expect(tabs[5]?.hasClass('is-active')).toBe(true);
		expect(panels[5]?.hasAttribute('hidden')).toBe(false);
		tabs[5]?.dispatchEvent({ type: 'keydown', key: 'Home' });
		expect(tabs[0]?.hasClass('is-active')).toBe(true);
		tabs[0]?.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
		expect(tabs[8]?.hasClass('is-active')).toBe(true);
	});

	it('重绘设置页后停留在当前页签', () => {
		const { tab } = render();
		const root = tab.containerEl as unknown as FakeElement;
		root.findAll((el) => el.hasClass('cos-tab'))[2]?.click();

		tab.display();

		const tabs = root.findAll((el) => el.hasClass('cos-tab'));
		const panels = root.findAll((el) => el.hasClass('cos-tab-panel'));
		expect(tabs[2]?.hasClass('is-active')).toBe(true);
		expect(tabs[2]?.attrs['aria-selected']).toBe('true');
		expect(panels[2]?.hasAttribute('hidden')).toBe(false);
		expect(panels.filter((el) => !el.hasAttribute('hidden'))).toHaveLength(1);
	});

	it('顶部状态概览反映加密与备份桶状态', () => {
		const { tab } = render({
			bucket: 'b-125', region: 'ap-beijing', secretId: 'id', secretKey: '',
			encryptSecretKey: true, secretKeyEncrypted: { ciphertext: 'c', iv: 'i', salt: 's', iterations: 210000 },
			enableBackupBucket: true, manualUploadMode: true,
		});
		const root = tab.containerEl as unknown as FakeElement;
		expect(root.findAll((el) => el.hasClass('cos-pill')).map((el) => el.textContent)).toEqual(['配置已就绪', '上传模式：手动', '密钥：已锁定', '备份桶：已启用']);
	});

	it('用当前设置初始化各控件的值', () => {
		render({
			secretId: 'id',
			bucket: 'b-1',
			region: 'ap-beijing',
			publicRead: true,
			namingPattern: '{year}/{filename}',
			allowedFileExtensions: 'pdf',
		});

		expect(input('Secret Id').value).toBe('id');
		expect(input('Bucket').value).toBe('b-1');
		expect(setting('Region').dropdown?.value).toBe('ap-beijing');
		expect(setting('公有读存储桶').toggle?.value).toBe(true);
		expect(input('上传命名模板').value).toBe('{year}/{filename}');
		expect(input('允许的文件类型').value).toBe('pdf');
	});

	it('“允许的文件类型”使用多行输入，其余为单行', () => {
		render();

		expect(setting('允许的文件类型').textArea).not.toBeNull();
		expect(setting('允许的文件类型').text).toBeNull();
		expect(setting('Bucket').text).not.toBeNull();
	});
});

describe('文本设置项', () => {
	it('输入会被 trim 后保存', async () => {
		const { plugin } = render();

		await type('Bucket', '  my-bucket-125  ');

		expect(plugin.settings.bucket).toBe('my-bucket-125');
		expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
	});

	it.each(['Secret Id', 'Secret Key', 'Bucket'])('%s 变更后重建上传器', async (name) => {
		const { plugin } = render();

		await type(name, 'x');

		expect(plugin.initUploader).toHaveBeenCalledTimes(1);
	});

	it.each(['自定义域名', '存储路径前缀', '上传命名模板', '允许的文件类型'])(
		'%s 变更不会重建上传器',
		async (name) => {
			const { plugin } = render();

			await type(name, 'x');

			expect(plugin.initUploader).not.toHaveBeenCalled();
		},
	);

	it('已授权 CDN：接受单个根斜杠并保存标准 origin', async () => {
		const { plugin } = render({ allowCustomCdnDomain: true, bucket: 'b-125', region: 'ap-beijing' });

		await type('自定义域名', '  https://img.example.com/  ');

		expect(plugin.settings.customDomain).toBe('https://img.example.com');
	});

	it('存储路径前缀：去除首尾斜杠，保留中间层级', async () => {
		const { plugin } = render();

		await type('存储路径前缀', ' /blog/images/ ');

		expect(plugin.settings.prefix).toBe('blog/images');
	});

	it('上传命名模板：去除首尾空白', async () => {
		const { plugin } = render();

		await type('上传命名模板', '  {year}/{filename}  ');

		expect(plugin.settings.namingPattern).toBe('{year}/{filename}');
	});

	it('允许的文件类型：原样保存（解析时再容错）', async () => {
		const { plugin } = render();

		await type('允许的文件类型', ' pdf, zip ');

		expect(plugin.settings.allowedFileExtensions).toBe(' pdf, zip ');
	});
});

describe('开关设置项', () => {
	async function toggle(name: string, value: boolean): Promise<void> {
		await setting(name).toggle?.changeHandler?.(value);
	}

	it.each([
		['公有读存储桶', 'publicRead', '已开启公有读模式，请确保COS存储桶已设置为公有读权限'],
		['启用规则图片命名', 'enableCustomNaming', '已开启规则图片命名'],
		['上传后删除本地附件', 'deleteLocalAfterUpload', '已开启：上传成功后将安全删除本地附件'],
		['启用多格式文件上传', 'enableFileUpload', '已开启多格式文件上传'],
	] as const)('%s：开启时保存并提示，关闭时只保存', async (name, key, notice) => {
		const { plugin } = render();

		await toggle(name, true);
		expect(plugin.settings[key]).toBe(true);
		expect(Notice.messages).toEqual([notice]);

		Notice.reset();
		await toggle(name, false);
		expect(plugin.settings[key]).toBe(false);
		expect(Notice.messages).toEqual([]);
		expect(plugin.saveSettings).toHaveBeenCalledTimes(2);
	});

	it('手动上传模式：开启不弹提示', async () => {
		const { plugin } = render();

		await toggle('手动上传模式', true);

		expect(plugin.settings.manualUploadMode).toBe(true);
		expect(Notice.messages).toEqual([]);
	});

	it('云端回收开关与等待时间保存，不影响本地删除设置', async () => {
		const { plugin } = render({ deleteLocalAfterUpload: false });
		await toggle('启用云端自动回收', false);
		await toggle('链接移除后回收', false);
		await toggle('笔记删除后回收', false);
		await type('回收等待时间（秒）', '60');
		expect(plugin.settings).toMatchObject({
			autoRecycleCos: false,
			recycleOnLinkRemoval: false,
			recycleOnNoteDelete: false,
			recycleDelaySeconds: 60,
			deleteLocalAfterUpload: false,
		});
	});
});

describe('Region', () => {
	it('提供全部地域选项，值与标签一致', () => {
		render();
		const { options } = setting('Region').dropdown ?? { options: new Map() };

		expect(options.size).toBe(22);
		expect(options.get('ap-guangzhou')).toBe('广州（ap-guangzhou）');
		expect(options.get('eu-frankfurt')).toBe('法兰克福（eu-frankfurt）');
	});

	it('选择后保存', async () => {
		const { plugin } = render();

		await setting('Region').dropdown?.changeHandler?.('ap-shanghai');

		expect(plugin.settings.region).toBe('ap-shanghai');
		expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
	});
});

describe('图片有效期', () => {
	const DAY = 24 * 60 * 60;

	it('选项值为秒数；当前值被选中', () => {
		render({ expiration: 12 * 30 * DAY });
		const dropdown = setting('图片有效期').dropdown;

		expect([...(dropdown?.options.entries() ?? [])]).toEqual([
			[String(30 * DAY), '1个月'],
			[String(180 * DAY), '半年'],
			[String(360 * DAY), '1年'],
			[String(1080 * DAY), '3年'],
			[String(1800 * DAY), '5年'],
			[String(7300 * DAY), '20年'],
			[String(18250 * DAY), '50年'],
			[String(36500 * DAY), '永久'],
		]);
		expect(dropdown?.value).toBe(String(360 * DAY));
	});

	it('选择有效选项后保存秒数', async () => {
		const { plugin } = render();

		await setting('图片有效期').dropdown?.changeHandler?.(String(30 * DAY));

		expect(plugin.settings.expiration).toBe(30 * DAY);
		expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
	});

	it.each(['abc', '', '0', '-5', '600abc', '600'])('非法值 %j：提示且不保存', async (value) => {
		const { plugin } = render();
		const before = plugin.settings.expiration;

		await setting('图片有效期').dropdown?.changeHandler?.(value);

		expect(plugin.settings.expiration).toBe(before);
		expect(plugin.saveSettings).not.toHaveBeenCalled();
		expect(Notice.messages).toEqual(['请选择有效的时间选项']);
	});
});

describe('测试连接按钮', () => {
	async function clickTest(): Promise<void> {
		await setting('权限与连接检查').button?.clickHandler?.();
	}

	it('按钮文案', () => {
		render();
		expect(setting('权限与连接检查').button?.text).toBe('测试连接');
	});

	it('未初始化上传器：提示先配置', async () => {
		render();

		await clickTest();

		expect(Notice.messages).toEqual(['请先配置COS设置']);
	});

	it.each([
		[true, 'COS连接测试成功！'],
		[false, 'COS连接测试失败，请检查控制台日志'],
	])('连接结果 %s -> %s', async (ok, message) => {
		const { plugin } = render();
		plugin.uploader = { testConnection: vi.fn(() => Promise.resolve(ok)) };

		await clickTest();

		expect(Notice.messages).toEqual([message]);
	});

	it('测试结果同步显示在页面内状态行', async () => {
		const { plugin, tab } = render();
		plugin.uploader = { testConnection: vi.fn(() => Promise.resolve(false)) };

		await clickTest();

		const root = tab.containerEl as unknown as FakeElement;
		const status = root.findAll((el) => el.hasClass('cos-inline-status'))[0];
		expect(status?.textContent).toContain('COS 连接测试失败');
		expect(status?.hasClass('is-error')).toBe(true);
	});

	it('点击测试时设置防抖与按钮禁用状态，防止频繁连点', async () => {
		const { plugin } = render();
		let resolveConnection: (ok: boolean) => void = () => undefined;
		plugin.uploader = {
			testConnection: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveConnection = resolve;
					}),
			),
		};

		const btn = setting('权限与连接检查').button;
		// 第一次点击
		const firstClick = clickTest();
		expect(btn?.disabled).toBe(true);
		expect(btn?.text).toBe('测试中...');

		// 连点第二次（应被防抖拦截，不重复发起请求）
		await clickTest();
		expect((plugin.uploader as { testConnection: ReturnType<typeof vi.fn> }).testConnection).toHaveBeenCalledTimes(1);

		// 异步完成后恢复
		resolveConnection(true);
		await firstClick;

		expect(btn?.disabled).toBe(false);
		expect(btn?.text).toBe('测试连接');
		expect(Notice.messages).toEqual(['COS连接测试成功！']);
	});
});

describe('FR-10 security settings', () => {
	it('SecretKey 是密码输入，密文模式不回填密钥或通过普通 onChange 写明文', async () => {
		const { plugin } = render({ encryptSecretKey: true, secretKey: '' });
		expect(setting('Secret Key').text?.inputEl.type).toBe('password');
		expect(input('Secret Key').value).toBe('');
		await type('Secret Key', 'must-not-persist');
		expect(plugin.settings.secretKey).toBe('');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
		expect(Setting.instances.map((entry) => entry.name)).toContain('更新主桶 SecretKey');
	});
	it.each(['https://cos.ap-beijing.myqcloud.com', 'https://example.com/path', 'example.com', 'https://img.example.com'])('非法或未授权域名 %s 保存被拦截', async (value) => {
		const { plugin } = render({ bucket: 'b-125', region: 'ap-beijing' });
		await type('自定义域名', value);
		expect(plugin.settings.customDomain).toBe('');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
		expect(Notice.messages[0]).toContain('示例');
	});
	it('预览只生成链接，不保存或创建上传器', async () => {
		const { plugin } = render({ bucket: 'b-125', region: 'ap-beijing' });
		await setting('测试链接').button?.clickHandler?.();
		expect(Notice.messages).toEqual(['https://b-125.cos.ap-beijing.myqcloud.com/示例/hash8-test.png']);
		expect(plugin.saveSettings).not.toHaveBeenCalled();
		expect(plugin.initUploader).not.toHaveBeenCalled();
	});
});

describe('FR-02/08/09 设置', () => {
	it.each(['', 'NaN', '-1', '101', '1.5'])('非法图片质量 %j 不保存', async (raw) => {
		const { plugin } = render(); await type('图片质量', raw);
		expect(plugin.settings.imageQuality).toBe(85); expect(plugin.saveSettings).not.toHaveBeenCalled(); expect(Notice.messages).toHaveLength(1);
	});
	it('数值、枚举和去重开关保存有效值，非法枚举不保存', async () => {
		const { plugin } = render(); await type('图片质量', '70'); await type('最大图片宽度', '800'); await type('最大图片高度', '0'); await type('水印透明度', '0.5');
		await setting('水印位置').dropdown?.changeHandler?.('top-left'); await setting('备份失败策略').dropdown?.changeHandler?.('abort'); await setting('按 MD5 去重').toggle?.changeHandler?.(false);
		expect(plugin.settings).toMatchObject({ imageQuality: 70, maxImageWidth: 800, maxImageHeight: 0, watermarkOpacity: 0.5, watermarkPosition: 'top-left', backupFailurePolicy: 'abort', dedupeByHash: false });
		plugin.saveSettings.mockClear(); await setting('水印位置').dropdown?.changeHandler?.('middle'); await setting('备份失败策略').dropdown?.changeHandler?.('ignore'); await type('水印透明度', '2'); await type('最大图片宽度', '1.5');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});
	it('备份域名按备份桶身份校验，独立密钥为密码输入且加密模式不走明文保存', async () => {
		const { plugin } = render({ bucket: 'primary-125', backupBucket: 'backup-125', backupRegion: 'ap-beijing' });
		await type('备份自定义域名', 'https://backup-125.cos.ap-beijing.myqcloud.com'); expect(plugin.settings.backupCustomDomain).toBe('https://backup-125.cos.ap-beijing.myqcloud.com');
		expect(setting('备份 Secret Key').text?.inputEl.type).toBe('password');
		plugin.settings.encryptSecretKey = true; plugin.saveSettings.mockClear(); await type('备份 Secret Key', 'no-plaintext'); expect(plugin.saveSettings).not.toHaveBeenCalled(); expect(plugin.settings.backupSecretKey).toBe('');
	});
	it('重建按钮禁用至扫描结束，失败后恢复并提示', async () => {
		const { plugin } = render(); let finish!: () => void;
		const rebuild = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })); Object.assign(plugin, { rebuildDedupeIndex: rebuild });
		const button = setting('重建去重索引').button!, running = button.clickHandler?.(); expect(button.disabled).toBe(true); finish(); await running; expect(button.disabled).toBe(false); expect(rebuild).toHaveBeenCalledOnce();
	});
});

describe('FR-03/06/07 settings', () => {
	it('并发只接受 1–8 整数，排除规则原样保存', async () => {
		const { plugin } = render();
		for (const raw of ['0', '9', '3.5', 'NaN', '']) await type('批量并发数', raw);
		expect(plugin.settings.batchConcurrency).toBe(3); expect(plugin.saveSettings).not.toHaveBeenCalled();
		await type('批量并发数', '8'); expect(plugin.settings.batchConcurrency).toBe(8);
		await type('排除文件夹', 'Archive\n**/draft'); await type('排除标签', '#private, Project');
		expect(plugin.settings.excludedFolders).toBe('Archive\n**/draft'); expect(plugin.settings.excludedTags).toBe('#private, Project');
	});
	it('切换 permanent 需确认；取消不保存，确认后保存；trash 直接可选', async () => {
		const { Modal, ButtonComponent } = await import('./mocks/obsidian');
		const { plugin } = render(); const dropdown = setting('本地删除方式').dropdown!;
		const cancelled = dropdown.changeHandler?.('permanent'); Modal.lastInstance?.close(); await cancelled;
		expect(plugin.settings.deleteMode).toBe('trash'); expect(plugin.saveSettings).not.toHaveBeenCalled();
		const confirmed = dropdown.changeHandler?.('permanent'); ButtonComponent.instances.at(-1)?.clickHandler?.(); await confirmed;
		expect(plugin.settings.deleteMode).toBe('permanent'); expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
		await dropdown.changeHandler?.('trash'); expect(plugin.settings.deleteMode).toBe('trash');
	});
});
