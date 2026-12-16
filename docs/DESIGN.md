# Tencent Cloud COS Uploader Custom 实施策略

本文以 `docs/REQUIREMENTS.md` v1.0（2026-12-15）为唯一需求依据，根据当前 `src/`、`tests/`、构建配置和 Obsidian 类型声明编写。本文描述拟实施方案，不代表 FR 已实现或测试已通过。本轮交付仅为本文件；源码、测试、设置、发布元数据均不改动。

本次发布验收范围（2026-12-16 用户确认）：所有功能验证均在 macOS Obsidian 真实测试库中完成；本次发布验收仅限该平台和环境。iOS/Android 真机验收列为范围外、未验证，不再作为本次发布门槛。manifest 保持 `isDesktopOnly=false`，保留移动端运行兼容性与全部已实现的全局限流、像素/内存预算、能力探测和回退，不据此宣称移动端已验收。以下涉及平台门槛的说明以本范围为准。

## 1. 现状核对与架构目标

### 1.1 当前实现与必须处理的差距

| 文件/入口 | 当前实现已核实的行为 | 实施要求 |
| --- | --- | --- |
| `src/main.ts`：`loadSettings()` / `saveSettings()` | 默认值浅合并；整个 `settings` 直接 `saveData()`；初始化同步检查明文 `secretKey` | 增加类型校验、版本迁移、密文序列化和异步凭据解锁，运行时明文不得混入持久化设置 |
| `src/uploader.ts`：`uploadFile()` | `File.arrayBuffer()` → 签名 PUT → 仅检查 HTTP 200 → 生成 URL；没有上传校验、MD5 或跨会话去重 | 抽出传输与校验，上传器负责统一管线，所有上传入口复用 |
| `src/uploader.ts`：`testConnection()` | 访问桶根目录 `?max-keys=1`，实质是 ListObjects；403 返回 false | 区分列举权限与对象读写能力；不得因缺少 ListBucket 权限禁用上传 |
| `src/uploader.ts`：命名、URL | 模板有日期/计数等变量；仅移除 `.`、`..` 路径段；`normalizeOrigin()` 会补 HTTPS，没有域名合法性校验 | 保留模板语义并增加净化；签名、链接生成、域名识别共用严格域名策略 |
| `src/attachment-links.ts` | 已能提取 `![[目录/图.png]]`，但先收集全部 wiki、再收集 Markdown，非源码顺序；Markdown 正则不支持平衡括号；`isImage` 表示是否带 `!`，并非文件类型 | 用统一、带位置的解析器；图片/附件最终依据解析到的文件扩展名分类 |
| `src/main.ts`：`findAttachmentFile()` | metadataCache → 库路径 → 笔记相对路径 → 全库同名文件回退 | 保留合理解析顺序，限制含目录路径的同名回退，避免误上传或误删除别处同名文件 |
| `src/main.ts`：`syncNoteAttachments()` | 先处理本地附件，再处理外链图片；成功项合并后一次 `vault.modify()`；写回成功才删文件 | 保留一次提交成功项的原则，补齐文本冲突检查、跨笔记引用保护和逐项结果 |
| `src/main.ts`：批量命令 | 串行，只有确认框和 Notice；同步文案写“不会删除本地文件”，实际调用删除流程；同步跳过 `-backup.md`，下载不跳过 | 新增预演、有限并发、取消、进度和可复制报告；文案从实际操作策略生成 |
| `src/main.ts`：自动上传 | `manualUploadMode` 控制粘贴/拖拽及新附件自动上传；布局就绪后监听 create，500 ms 检查，最多两次重试 | 保留触发语义；增加排除检查、解锁等待、下载期间 create 抑制和笔记互斥 |
| `src/main.ts`：选区与有效期刷新 | 选区上传后直接 `replaceSelection()`；刷新通过另一条正则取图片 URL，再只取文件名重新签名 | 选区提交前确认选区/笔记未变化；刷新复用解析器、域名校验与完整 key，避免丢失子目录 |
| `src/image-resizer.ts` / `src/image-matching.ts` | 桌面拖拽修改 `*宽度` / `\|宽度`；匹配有宽松文件名回退 | 保留现有交互；宽松匹配只用于显示缩放，不能作为上传、下载、删除的文件身份依据 |
| `src/settings.ts` / `src/modal.ts` | 设置即时保存，通用文本框；确认框关闭视为取消，且只结算一次 | 扩展分组、数值/枚举验证、密码输入及专用弹窗；保留关闭即取消的约定 |

需求记录的子目录 wiki 断链是必须覆盖的端到端回归场景；当前提取正则本身已经支持斜杠，不能把修复等同于“给正则加 `/`”。需要验证解析、文件解析、上传结果绑定、替换、写回、删除整条链路，尤其是中文、括号、别名、同名文件和漏替换时的删除保护。

### 1.2 现有测试基础

`vitest.config.mjs` 默认使用 Node 环境，通过 alias 加载 `tests/mocks/obsidian.ts`；`image-resizer.test.ts` 单独使用 jsdom。`tests/helpers/env.ts` 提供虚拟库、插件内部方法访问和事件入口，上传器与弹窗有独立 mock。

- `uploader.test.ts` 已覆盖 PUT 状态、命名变量、签名、公有读、下载、域名识别；没有校验、去重或加密测试。
- `attachment-links.test.ts` 已覆盖 wiki、Markdown、宽度、PDF；没有子目录复杂文件名的完整同步回归、位置替换或括号扫描测试。
- `plugin-sync.test.ts` 已覆盖一篇笔记部分成功、重复引用仅上传一次、写回后删除、写回失败不删、外链转存、下载与 create 自动上传。
- `plugin-editor.test.ts` / `plugin-lifecycle.test.ts` 已覆盖同步拦截粘贴、手动模式、启动不等待慢连接、批量确认和移动端不注册缩放器。
- `settings.test.ts` / `modal.test.ts` 已覆盖设置保存、防重复测试连接、关闭即取消；`utils.test.ts`、`image-matching.test.ts`、`image-resizer.test.ts` 作为原有功能回归保留。

现有测试中的“任意 CDN 默认可用”“仅按 basename 刷新任何外部域名”“模板时间含冒号”“确认后才扫描”等断言会随明确的新需求改变。届时同步调整预期并增加替代安全断言，不能为了让旧预期通过而绕过新策略，也不能删除这些场景的覆盖。本阶段不执行或改写测试。

## 2. 总体架构与文件级改动清单

### 2.1 处理链与职责边界

```mermaid
flowchart TD
    Entry[命令 / 文件菜单 / 选区 / 粘贴拖拽 / create] --> Rules[排除判断与操作上下文]
    Rules --> Plan[解析引用 / 解析库内文件 / 生成预演计划]
    Plan --> Runner[有限并发调度器：跨笔记并发、篇内顺序]
    Runner --> Transfer[NoteTransfer：收集成功项与替换计划]
    Transfer --> Upload[Uploader：图片处理 → MD5 → 主桶去重或 PUT → 校验 → 备份]
    Upload --> COS[CosClient / ObjectVerifier / DedupeIndex]
    Transfer --> Download[下载 → 长度与 MD5 校验 → 新建本地附件]
    Upload --> Commit[NoteCommitter：冲突检测、每篇一次提交]
    Download --> Commit
    Commit --> Cleanup[本地引用与源文件复查 → 按设置删除]
    Runner --> Report[进度 / 失败清单 / 可复制报告]
    Health[链接体检] --> Plan
    Health --> COS
    Store[SettingsStore / CredentialVault] --> Upload
    Store --> COS
```

三个状态必须独立：远端对象成功不代表笔记已改链；笔记在内存中改链不代表已落盘；两者均成立也不代表可以删除仍被其他笔记引用的本地文件。`UploadResult` 不负责删除，`NoteCommitter` 不发网络请求，`AttachmentCleanup` 只接收已提交的成功项。

### 2.2 现有文件的拟修改范围

| 文件 | 具体改动 |
| --- | --- |
| `src/main.ts` | 保留插件生命周期和入口注册；初始化服务；把 `syncNoteAttachments()`、`uploadLocalAttachmentLinks()`、`uploadExternalImageLinks()`、`downloadCosAttachmentsInNote()` 委托给 `NoteTransfer`；批量委托 `BatchRunner`；加入两个新命令；`requireUploader()` 改为可等待解锁的 `ensureUploader()`；卸载取消任务并锁定凭据 |
| `src/types.ts` | 保留全部旧设置字段与类型；增加需求表全部字段、密文类型、传输状态、引用位置、计划/进度/报告 DTO；扩充 `NoteContext`、`UploadResult`、`SyncStats` |
| `src/settings.ts` | 分组显示主桶、上传安全、命名、批量、排除、删除、备份、图片处理、域名与密钥安全；专用凭据保存入口；永久删除确认；域名预览；解锁/锁定/修改/清除主密码 |
| `src/uploader.ts` | 保留 `TencentCosUploader` 门面及 `uploadFile()`、`downloadObject()` 等调用概念；依赖注入配置快照、凭据、CosClient、校验器、索引、图片处理器；返回完整结果，不读写笔记 |
| `src/attachment-links.ts` | `extractAttachmentLinks()` 返回按位置排序的引用；增加扫描器、受保护文本区间与偏移替换；保留 `buildRemoteAttachmentLink()` / `buildLocalAttachmentLink()` 的格式与宽度支持 |
| `src/utils.ts` | 保留扩展名、MIME、错误提取与文件名工具；补齐图片 MIME；域名、命名安全逻辑迁入专用模块，禁止继续用 `normalizeOrigin()` 当校验器 |
| `src/modal.ts` | 保留 `confirmOperation()`；增加 `BatchPreviewModal`、`BatchProgressModal`、`BatchReportModal`、`LinkCheckReportModal`、`UnlockSecretsModal`、`MasterPasswordModal`；所有关闭路径只结算一次 |
| `src/image-resizer.ts` | 仅把源码引用查找逐步切换为共用解析器以适应括号/转义，保留拖拽阈值、宽度格式、桌面限制；不承担上传前图片变换 |
| `src/image-matching.ts` | 原有视觉匹配保留；对共用解析器接入补回归，禁止被文件解析器当作删除依据 |

### 2.3 拟新增模块

| 文件 | 主要符号与职责 |
| --- | --- |
| `src/settings-store.ts` | `normalizeSettings(raw)`、`serializeSettings()`、`SettingsStore.save()`：默认值、迁移、范围校验、串行保存、密文不变量 |
| `src/credential-vault.ts` | `CredentialVault`、`ensureUnlocked()`、`getCredentials(target)`、`setMasterPassword()`、`changeMasterPassword()`、`clearMasterPassword()`、`lock()`；WebCrypto 与会话状态 |
| `src/cos-client.ts` | `CosClient.putObject()`、`headObject()`、`getObject()`、`listObjectsPage()`、`signObjectUrl()`、`testCapabilities()`；签名与 `requestUrl` 适配、头字段归一化、错误脱敏 |
| `src/object-verifier.ts` | `ObjectVerifier.verifyUploadedObject()`、`verifyDownloadedBytes()`；长度、ETag、Content-MD5、完整回读策略 |
| `src/hash.ts` | `md5ArrayBuffer()`、`md5Blob()`、`normalizeETag()`、hex/base64 摘要转换；分块哈希与取消检查 |
| `src/dedupe-index.ts` | `DedupeIndex.load()`、`findOrUpload()`、`ensureScopeIndexed()`、`invalidate()`、`flush()`；持久索引、分页恢复、同 hash 单航班锁、目标作用域隔离 |
| `src/naming.ts` | `renderNamingPattern()`、`sanitizeObjectPath()`、`buildObjectKey()`、`encodeKeyForMarkdown()`、计数预留与冲突处理 |
| `src/domain-policy.ts` | `validateCustomDomain()`、`resolveObjectOrigin()`、`parseConfiguredCosUrl()`、`buildPublicUrl()`；主/备桶域名及安全 URL/key 统一规则 |
| `src/image-pipeline.ts` | `shouldProcessImage()`、`selectOutputFormat()`、`ImagePipeline.prepare()`；浏览器解码、画布处理、最终字节/MIME/扩展名和回退告警 |
| `src/attachment-resolver.ts` | `resolveLocalAttachment()`、`classifyAttachment()`；metadataCache 与路径解析、歧义处理、图片与附件区分 |
| `src/exclusion-rules.ts` | `compileFolderRules()`、`normalizeExcludedTags()`、`getNoteTags()`、`shouldExcludeNote()`、同步快速检查与缓存失效 |
| `src/note-transfer.ts` | `NoteTransfer.planNote()`、`uploadNote()`、`downloadNote()`；入口过滤参数、篇内顺序处理、成功项暂存、外链兼容处理 |
| `src/note-committer.ts` | `NoteCommitter.snapshot()`、`commit()`；按 notePath 互斥、文本版本检查、`vault.process()` 或编辑器单次 transaction、落盘确认 |
| `src/attachment-cleanup.ts` | `AttachmentCleanup.collect()`、`flush()`；已提交引用映射、全库剩余本地引用复查、源内容未变检查、trash/permanent 执行 |
| `src/batch-runner.ts` | `BatchRunner.plan()`、`run()`、`cancel()`；共享信号量、单篇顺序、操作取消令牌、统计和事件回调；体检复用调度基础能力 |
| `src/link-checker.ts` | `LinkChecker.scan()`、`checkUrls()`、`findOrphans()`、`formatReport()`；只读体检及完整性标记 |

逻辑模块通过小接口注入，避免让所有模块互相 import `main.ts`。日期、随机数、网络、画布、凭据提供器和索引存储均可替换，纯函数不依赖插件实例。只有入口层显示 Notice，服务层返回结构化结果，批量不会弹出上千条 Notice。

后续编码还需修改 `tests/` 中相应用例与 mock，新增下文测试文件；修改 `package.json`、锁文件以引入浏览器可用的增量 MD5 库 `spark-md5` 及必要类型声明，安装由 Hermes 执行；更新 `manifest.json`、`versions.json`、包版本为 1.2.0，保留 MIT；更新 `README.md` 并新增 `docs/IMPLEMENTATION.md`。这些均属于后续交付，不在本轮变更范围。

## 3. 设置、运行时数据与迁移

### 3.1 持久化设置

`data.json` 继续采用扁平 `TencentCosSettings`，不套 `{settings: ...}` 外壳。旧字段 `secretId`、`secretKey`、`bucket`、`region`、`prefix`、`expiration`、`publicRead`、`enableCustomNaming`、`enableFileUpload`、`allowedFileExtensions`、`customDomain`、`manualUploadMode`、`namingPattern`、`deleteLocalAfterUpload` 的名称、类型、默认值保持不变。

新增字段及默认值必须完整进入 `DEFAULT_SETTINGS`：

| 字段 | 类型 | 默认值/校验 |
| --- | --- | --- |
| `verifyAfterUpload` / `dedupeByHash` | boolean | 均为 `true` |
| `batchConcurrency` | number | `3`；整数 1–8 |
| `excludedFolders` / `excludedTags` | string | 均为 `''` |
| `deleteMode` | `'trash' \| 'permanent'` | `'trash'`；关闭仍由旧总开关控制 |
| `enableBackupBucket` | boolean | `false` |
| `backupBucket` / `backupRegion` / `backupPrefix` | string | 均为 `''` |
| `backupSecretId` / `backupSecretKey` | string | 均为 `''`；两者均空表示复用主凭据 |
| `backupCustomDomain` | string | `''` |
| `backupFailurePolicy` | `'warn' \| 'abort'` | `'warn'` |
| `compressImages` / `convertToWebp` | boolean | 均为 `false` |
| `imageQuality` | number | `85`；整数 1–100 |
| `maxImageWidth` / `maxImageHeight` | number | 均为 `0`；非负整数，0 表示不限 |
| `watermarkEnabled` / `watermarkText` | boolean / string | `false` / `''` |
| `watermarkOpacity` | number | `0.35`；有限数 0–1 |
| `watermarkPosition` | 四个角的字符串枚举 | `'bottom-right'` |
| `allowCustomCdnDomain` / `encryptSecretKey` | boolean | 均为 `false` |
| `secretKeyEncrypted` | `EncryptedSecret \| null` | `null` |
| `backupSecretKeyEncrypted` | `EncryptedSecret \| null` | `null`；设计补充字段，防止开启加密后备份密钥仍明文 |
| `settingsVersion` | number | `1`；设计补充字段，仅用于本插件迁移 |

`EncryptedSecret = { ciphertext: string; iv: string; salt: string; iterations: number }`，三个字符串为 base64。固定算法为 PBKDF2/SHA-256 + AES-GCM-256；迭代数不低于 210000，salt 16 字节，iv 12 字节。密文类型不加入任何明文或主密码字段。

读入时只按对应原类型接纳字段，缺失/类型错误/非有限数回落默认值；有限数越界夹到规定范围并提示修正，整数项先取整。设置页拒绝非法输入，不能依赖 HTML 控件的 min/max。枚举非法值回落默认值。深层密文对象单独校验，不能用任意对象覆盖默认值。

### 3.2 运行时模型

建议在 `src/types.ts` 明确定义以下模型，避免用“成功数”同时表示引用数与网络上传数：

```ts
type TargetRole = 'primary' | 'backup';
type VerificationState = 'verified' | 'skipped';
type TransferSource = 'uploaded' | 'deduped';
type TransferMode = 'all-attachments' | 'images-only';

interface ObjectRef {
  bucket: string;
  region: string;
  prefix: string;
  key: string;             // 完整 COS key，包含该目标的 prefix
  relativeKey: string;     // 去掉本目标 prefix 后的对象路径
}

interface PreparedAsset {
  bytes: ArrayBuffer;
  filename: string;
  extension: string;
  contentType: string;
  md5: string;             // 最终上传字节 MD5
  size: number;
  sourcePath?: string;
  sourceMd5?: string;      // 原始本地文件 MD5，删除前复查用
  warnings: string[];
}
```

- `NoteContext` 保留 `noteName`、`notePath`，增加 `folderPath`、`vaultName`；入口从 `TFile.parent` 和 `vault.getName()` 构造，不通过 Node 路径工具推导。
- `AttachmentLink` 保留 `raw/path/alt/isImage/isExternal`，增加 `start/end/line/syntax`；`end` 为开区间，`line` 为报告用的一基行号。`isImage` 兼容现有“带 `!`”语法含义，真实类别由 `ResolvedAttachment.kind: 'image' | 'attachment' | 'note' | 'unsupported'` 表示。
- `UploadResult` 保留 `url/displayName`，增加 `object: ObjectRef`、`md5/size/source/verification`、`backup: {status: 'disabled' | 'uploaded' | 'deduped' | 'failed'; object?: ObjectRef; error?: TransferFailure}` 与 `warnings`。主桶失败或备份 abort 不返回可提交的成功结果。
- `Replacement` 包含 `start/end/expectedRaw/replacement/assetId`；`CommittedAsset` 记录成功改链的引用、对象证明、本地源快照，不允许仅凭 `uploadedFiles: TFile[]` 删除。
- `TransferFailure` 包含 `notePath/line/raw/key/stage/code/httpStatus/reason/target`；`stage` 区分 resolve、prepare、upload、verify、backup、download、commit、delete。删除失败和备份 warn 不冒充主上传失败。
- `SyncStats.uploadedCount` 继续表示成功改链的上传引用数；新增 `uploadedObjectCount` 表示主桶实际 PUT 成功对象数，`downloadedObjectCount` 表示实际下载对象数，`dedupedCount` 表示经验证复用的唯一资源数；`dedupedReferenceCount` 另记引用数。`failedCount`、`cancelledCount`、`successCount` 以引用为单位，且成功只在笔记提交后计入。
- `BatchPlan` 包含设置快照指纹、笔记内容指纹、可执行引用、`noteCount/excludedNoteCount/localReferenceCount/cosReferenceCount/externalReferenceCount/estimatedFileCount/knownBytes/unknownSizeCount/predictedDedupeCount`；未知值显示“未知”，不能伪装为 0。
- `OperationContext` 包含 `id/settingsSnapshot/cancelToken/generation/semaphore/onProgress`。主/备桶配置、排除和删除策略在一次操作中冻结；设置改动在下一次操作生效，不能让进行中的校验与上传落入不同桶。

### 3.3 从旧 `data.json` 迁移

1. Hermes 将旧目录的 `data.json` 复制到独立插件目录。新插件只读自己的数据，不自动修改旧目录，也不读取用户的其他凭据文件。
2. `loadSettings()` 调用 `normalizeSettings(await loadData())`，缺少 `settingsVersion` 视为旧数据。保留全部旧设置，补齐上述默认值；缺少索引文件按空缓存处理。首次加载只在内存迁移，不无条件重写磁盘。
3. 旧 `deleteLocalAfterUpload=true` 映射为仍启用删除且 `deleteMode='trash'`；不自动选择永久删除。新 `verifyAfterUpload=true`、`dedupeByHash=true` 立即生效，可能增加读/列举请求，设置页说明权限与性能影响。
4. 旧 `customDomain` 原字符串保留用于显示和修复，不自动授权 CDN，也不自动改写历史笔记。无协议、服务端点、路径或未授权 CDN 在运行时降级默认桶域名并提示；用户按 FR-10 修正/授权后才作为当前配置域名使用。
5. 不自动开启密钥加密；旧明文模式继续工作。开启时先收集并验证主密码，再同时加密已配置的主/独立备份 SecretKey，生成完整候选设置，串行 `saveData()` 成功后切换运行状态，明文两个字段置空。
6. 若已标为加密但密文缺失/损坏，进入 `recoveryRequired`，禁止凭据请求和会覆盖该异常数据的自动保存；提示重新输入密钥或恢复原数据。密文不可解密时不回退使用遗留明文，不用空默认值悄悄覆盖密文。
7. `SettingsStore` 对保存排队，并在写出前断言 `encryptSecretKey=true` 时 `secretKey === '' && backupSecretKey === ''`，有效的独立备份凭据有对应密文。保存异常保留上一个有效配置，不让后台防抖的旧保存覆盖加密/改密码结果。

上游 v1.0.5 可继续读取未加密的旧字段；开启加密后的空 SecretKey 不能供上游使用。回退上游前需在本插件验证主密码并清除加密，或由用户恢复原配置。不开启“为了兼容上游而同时保存明文”的后门。

### 3.4 去重索引存储

索引单独存放在 `<插件目录>/cos-index.v1.json`，路径由 `manifest.dir` 获取，必要时通过 `vault.configDir` 与插件 id 拼接；读写均使用 `vault.adapter`。不与扁平设置混存，不保存任何 SecretKey、Authorization、主密码或签名 URL。

```ts
interface DedupeIndexData {
  version: 1;
  scopes: Record<string, {
    bucket: string;
    region: string;
    prefix: string;
    entries: Record<string, Array<{
      key: string; size: number; etag?: string;
      md5: string; verifiedAt?: number;
      evidence: 'verified-upload' | 'verified-readback' | 'list-etag' | 'put-only';
    }>>;                   // hash -> 多个候选，命中仍须在线验证
    unhashedCandidates: Array<{
      key: string; size: number; etag?: string;
    }>;                    // 分片等未知 MD5 对象也要跨会话保留
    scan: {
      complete: boolean; marker?: string;
      startedAt?: number; completedAt?: number;
    };
  }>;
}
```

`scopeId` 使用 `JSON.stringify([bucket, region, normalizedPrefix])`，不使用模糊字符串拼接；前缀 `a` 对应 `a/` 下对象，不包含 `abc/`。主/备桶使用相同算法但独立作用域，域名/SecretId 不作为对象身份。索引只是可重建的提示，任何缓存内容都不能直接授权删除或改链。

同一进程串行合并索引更新，先写临时文件再 rename；临时文件无法完成时保留旧索引，损坏/未知版本按失效缓存重建，不阻塞设置加载。适配器 rename 不等同于跨设备事务；跨设备同步合并只影响命中率，不能影响正确性。成功 PUT 校验后尽快持久化，不只在卸载时保存；关闭校验的 PUT 200 也可保存为 `put-only` 候选，不能标记 verified，复用时必须在线校验。写入失败告警“跨会话缓存未保存”，当前会话仍可工作，重启从 ListObjects 恢复。

## 4. FR-01—FR-11 实现策略、边界与风险

### FR-01 上传后与下载前校验

`CosClient.putObject()` 返回 `PutReceipt`（状态、key、请求字节数、响应头），只接受 HTTP 200。发送 `Content-Type`，可附带对同一份字节计算的 `Content-MD5` 与 `x-cos-meta-content-md5`；参与签名的请求头必须与实际发送一致。继续遵守当前 Electron 约束：Host 参与签名但不能手工放入 `requestUrl.headers`。

`verifyUploadedObject(target, key, prepared)` 在生成可提交结果前执行：

1. 对规范的桶域名发起已签名 HEAD，大小来自实际 `prepared.bytes.byteLength`。校验不经 CDN 缓存，不依赖公有读权限；发布链接的实际可达性另外由体检检查。
2. 归一化头字段大小写，解析非负 `Content-Length`。HEAD 200、长度一致且去掉引号后的强 ETag 为 32 位 hex 并等于小写 MD5，则验证通过。弱 ETag 不当作确定 MD5。
3. HEAD 不支持（如 405/501）或缺少可用长度/摘要、ETag 为分片形式时，最多一次完整 GET 回读，要求 HTTP 200、实际字节数等于待上传长度、回读 MD5 等于本地 MD5；若 GET 提供长度头，也必须一致。小范围 GET 的片段不能证明整对象 MD5，不能拿 206 的片段长度充当对象长度。
4. HEAD 已明确返回长度不符或普通 MD5 ETag 不符，直接失败；403、404 或网络错误保留具体原因，不把鉴权失败当作“不支持 HEAD”后无限重试。明确的瞬时错误可有限重试，但不得重复回读或无界重试。
5. GET 前如果 HEAD 已表明对象大于待上传长度，禁止回读该错误对象；无界内容和超大对象受内存预算限制，无法安全回读则返回明确校验失败，保留本地文件，不能以“移动端”为由默认为成功。

`verifyAfterUpload=false` 对新 PUT 跳过上述校验，结果标记 `verification='skipped'`，只有 PUT 200 才允许后续改链。预演/确认文案必须改为“上传返回 200 后……”并明确本次未启用完整性校验。**去重命中始终在线验证，即使该开关关闭**，这是 FR-02/FR-06 的独立保护要求。

下载时 `downloadObject()` 返回字节和响应头，不立即写文件；默认按同一设置开启 `verifyDownloadedBytes()`：长度与 GET/必要 HEAD 头一致；存在 Content-MD5 或普通 MD5 ETag 时与整段下载 MD5 比对，多个可信摘要相互冲突则失败。旧分片对象可用同一对象版本对应的已验证摘要或 `x-cos-meta-content-md5`；没有任何可用独立摘要时不得声称 MD5 校验通过，默认报“无法取得可验证摘要”并保留链接，用户可显式关闭校验后重试。不能把刚算出的 MD5 自己与自己比较作为完整性证明。关闭校验时仍检查状态和可用长度，报告校验被跳过。

边界与风险：零字节文件也有确定 MD5；ETag 不能总是假定为 MD5；签名 HEAD 必须用 HEAD 方法；禁止把 GET 签名直接用于 HEAD。`requestUrl` 会缓冲响应，无法提供流式硬上限，超大文件需提前检查体量并串行处理；结果校验失败不能清理云对象，只报告可能遗留对象。普通 MD5 用于内容一致性/去重，不作为恶意碰撞防护机制。

### FR-02 MD5 去重与跨会话索引

WebCrypto 不提供标准 MD5，使用浏览器可用的 `spark-md5` ArrayBuffer 增量接口封装于 `hash.ts`；不引用 Node `crypto` / `Buffer`。原文件哈希与图片处理后的哈希分开，去重、命名和校验一律使用后者。

`DedupeIndex.findOrUpload(scope, prepared, context)` 的流程：

1. 载入持久索引，按 `md5 + size` 过滤候选；对 `list-etag` 等所有来源的命中都调用 FR-01 在线验证。通过才复用 key，再根据当前 `publicRead/expiration/customDomain` 生成新 URL；不缓存签名 URL，不递增 counter。
2. 候选 404、摘要或长度不符即移除失效项，尝试下一候选；其他校验失败同样不能复用。没有可用候选则进入正常新上传，上传也必须满足相应校验策略，鉴权失败不得靠“命中失败”绕过。
3. 首次未命中且作用域从未完整扫描时，执行 `ensureScopeIndexed()`：签名 ListObjects，`prefix` 规范化后加目录边界，每页建议 500 条；解析 `Contents/Key/Size/ETag`、`IsTruncated/NextMarker`。支持 SDK 可用的响应解析或浏览器 DOMParser 的命名空间 XML 解析，不用正则切 XML。
4. 普通 32 hex ETag 进入候选索引；目录占位对象跳过。分片/不可解释 ETag 进入持久化 `unhashedCandidates`，运行时按 size 建辅助索引，本次所需大小相同的候选才进一步 HEAD 查询摘要，仍未知时逐个完整 GET 计算并与本地目标 MD5 比较；受取消令牌与内存预算约束。查明摘要后移入对应 hash 条目。未知摘要候选不能在扫描完成/重启时丢弃，否则后续上传其他大小的文件将无法发现这些旧对象。不能把“ETag 不是 MD5”写成“内容必不相同”。
5. 每页完成后保存 marker/部分有效条目；取消或某页失败不能置 `complete=true`。检测重复 marker/无进展，避免无限循环。恢复时重放末页安全合并；COS 列举不是快照，跨页变化留给命中验证与后续刷新处理。
6. 完整扫描有效期 `INDEX_TTL_MS` 设为 24 小时；有效期内未命中不重复全桶扫描。过期后一次操作最多触发一次增量合并式全扫描，并提供“重建去重索引”按钮供外部新增对象后刷新。新 PUT 成功即时更新候选/已验证索引，区分 `put-only` 与 verified。TTL 内其他客户端刚上传的未知对象可能暂时未命中，报告中说明缓存的时效性，不能宣称跨设备强一致。
7. ListObjects 403 时本轮标记作用域列举受限，给出缺少 ListBucket 的中文提示；仍可验证并复用已持久化的对象，未命中正常上传，不反复列举。没有 ListObjects 权限无法发现任意旧对象，明确展示“去重仅覆盖已知索引”；不能承诺该降级下桶内零重复。

同一作用域、相同 `md5+size` 使用单航班锁：首个任务完成“查找→可能 PUT→校验→入索引”，等待任务重新验证后复用，避免两个并发笔记同时未命中而双 PUT。`dedupeByHash=false` 完全绕过索引查找与构建，但保留图片管线、必要命名哈希与安全写入；相同路径引用的篇内缓存仍可复用同一次结果，这是原有行为。

`{counter}` 只在主桶确实要发起新对象 PUT 时提交一次预留，失败 PUT 不回滚已使用序号，同一逻辑对象的网络重试不重复增长；主桶去重命中、备份补传不增主计数。默认仍为每篇会话内计数，跨会话命名碰撞由 FR-05 防覆盖保护处理，不依赖 counter 永不重置。

主桶命中也必须进入备份分支；备份有独立 scope/hash 索引，缺失就用同一份 `prepared.bytes` 补传。索引不能只绑定源路径、笔记路径、文件名或图片处理配置；同源字节变更/输出格式不同会产生不同 MD5，缓存不能复用错误结果。

### FR-03 批量并发、预演、取消与每篇原子改写

两个现有命令 id 保留。`BatchRunner.plan(direction)` 只读取笔记、解析引用与元数据、读取已存在索引；不得 PUT、创建附件、改笔记、删文件或递增 counter，也不为“预估命中”触发完整索引构建。可用本地哈希精算作为预演选项；默认只报告能可靠预判的命中，经过图片处理前的原图哈希不得冒充最终命中。

预演展示处理笔记数、按方向区分的引用数、唯一文件/对象估计、已知字节、未知体量、排除数量、可预判命中、删除模式、校验与备份策略。支持“开始执行”“仅预演”“取消”；关闭视为取消。预演允许只读 HEAD 查询 COS 大小，不能 GET 全部远端图片来伪装精确估算。同步保留 `-backup.md` 旧跳过规则，并与用户排除数分别统计；下载不应用上传排除规则。

从同一份有效配置快照生成执行策略与确认文案：删除关闭为“不删除本地附件”；trash 为“上传成功并按设置完成校验、链接写回后移入回收站”；permanent 为“……永久删除，不可恢复”。校验关闭时明确写上传 200 替代完整性校验。不得保留当前固定的“不会删除本地文件”。

调度以笔记为 worker 单位，同时最多 `batchConcurrency` 篇；每篇按引用的源码位置依次处理。底层网络调用共用该操作的信号量，主/备桶和索引请求也占用槽位，不能主桶 3 并发再无界开启备份。不要在持有网络槽位时等待需要相同槽位的嵌套请求；索引共享构建只占实际请求的槽位。篇内执行顺序：

1. `snapshot(note)` 读取权威文本与内容指纹，解析完整引用。先按 sourcePath 或完整对象身份建立本篇缓存，再按源码顺序逐项处理；相同文件无需多次处理图片或上传。
2. 上传/下载结果仅进入 `Replacement[]`，失败项保留原文且记录错误；按偏移从后往前构造新文本，检查 `expectedRaw` 与区间不重叠。禁止多次 `String.replace(raw, ...)` 误替换同文内容、代码示例或失败位置。
3. 对已关闭笔记使用 `vault.process(note, current => ...)`，回调只做同步比较与替换；`current` 与源快照不一致则整篇提交冲突，不覆盖用户编辑。本轮不在冲突后盲目 rebase，重跑自然复用远端结果。
4. 对打开的 MarkdownView，以最新编辑器文本为快照；提交前确认同一文件、同一文本，再一次 `editor.transaction()` 提交所有变更，调用公开 `view.save()` 并复读确认落盘；存在多个不同内容的打开视图则报冲突。选区命令固定原始范围与原文，不能上传结束后替换用户已经改变的当前选区。仅编辑器已变、保存失败时不删附件，报告待保存状态，不用旧文本覆盖新的用户编辑。
5. 全部失败/无改动时不调用写入；部分成功时只提交成功项一次。只有提交和落盘确认成功后才计入引用成功数和删除候选。这里的“原子”是每篇一次文本提交，不是跨文件系统与 COS 的分布式事务。

取消策略由 `CancelToken` 明确约定：

- 取消立即停止新笔记、新引用及索引新页的调度；不再开始新的删除。已经进入某一引用的关键处理链允许主/备桶、校验和必要本地保存收尾，不把半个引用当作成功。
- 已在处理的笔记把取消前成功准备的项一次提交，失败和未调度项保留原文；其成功项计入成功，其余未开始引用计入取消。尚未开始的笔记不写入。若取消发生在提交期间，等待这一次提交结束。
- `requestUrl` 没有通用 AbortSignal 保证，不能承诺中断已经发送的网络请求；显示“正在取消，等待在途操作结束”。令牌防止迟到回调另起任务，卸载后的 generation 检查禁止新的笔记提交/删除。未落盘的上传对象可能遗留，保留索引供重试，不自动删除。
- 批量下载的附件经过验证后才 `createBinary()`，本篇下载结果在提交前属于暂存结果。提交冲突/取消导致未引用的新文件，仅可回滚本操作新建、内容未变且确无其他引用的文件；无法证明则保留并在报告中列明。原有同名文件绝不覆盖或回滚。
- 下载期间抑制这些新附件的 create 自动上传，并保留短期路径标记直到对应异步事件消费；不能只在 `await createBinary()` 的同步范围设置一个布尔值。

不同入口共用 notePath 锁；同一笔记的批量、create、选区、当前图片操作不得交错写入。批量任务重复启动提示已有任务，可查看或取消，不叠加两个全库操作。统计以引用终态为准；报告另外显示已 PUT 但未提交对象数、备份警告、删除失败和提交冲突，避免网络完成就显示“成功改链”。

进度更新节流约 100–200 ms，每处理一定数量的扫描记录/哈希块让出事件循环。结束弹窗包含成功/失败/取消/去重、失败的笔记路径与行号、raw 或 key、阶段、HTTP 状态和原因；支持 `navigator.clipboard.writeText()`，不可用时提供只读文本框手动复制，不能依赖 Electron clipboard。

### FR-04 COS 链接体检与孤儿对象

新增 `check-cos-links` 命令。`LinkChecker.scan()` 使用同一解析器和 `parseConfiguredCosUrl()` 扫描全库 Markdown，**包括上传排除笔记和 `-backup.md`**；孤儿判断必须看到所有仍在使用的引用。识别当前主桶默认域名及已通过校验的自定义域名，不扫描其他桶/任意外链。

同时建立两个集合：完整原始 URL → 所有引用位置；`bucket/region/key` → 引用集合。报告分别展示总引用数、唯一 URL 数、唯一对象数，不把“同对象两个签名 URL”当作一个可达性检查。HEAD 检查原文 URL，不能先重新签名把已过期的笔记链接伪装成健康；HEAD 失败时回退原 URL 的 GET（私有 GET 签名对 HEAD 返回 403 很常见），GET 200 才记成功。可用 Range 减少读取，206 记为“范围可达”单列；需要计入严格 200 时再执行受预算控制的完整 GET，不能把 206 改称 200。禁止输出携带密钥的请求信息，签名 query 在控制台和复制报告中脱敏，关联位置/raw 可保留无 query 的可定位文本。

体检复用并发限制、取消、进度和报告；不依赖解锁即可检查公开原 URL。孤儿检测是可选第二步，需解锁签名 ListObjects，`findOrphans()` 完整分页当前 bucket+prefix，然后减去全库已引用 key（忽略签名 query，路径只解码一次）。结果包含 key、size、总对象数和总字节；目录占位排除，引用暂不可达也仍算引用，不因 404 把它算成“未引用”。

遇 ListObjects 403 明确提示“缺少 ListBucket/ListObjects 权限，链接检查已完成，无法完整判断孤儿对象”；取消、中途页失败、Markdown 读取失败、疑似配置域名链接解析失败时标记报告不完整，不发布确定的孤儿总数。不用不完整的去重索引代替全量列举；不创建临时 COS 对象来测试权限。

此命令不改笔记、不创建附件、不调用任何云删除或本地删除函数。ListBucket 允许列举并不等于 GetObject/PutObject 可用；`testCapabilities()` 返回分项 `ok/denied/unknown`，设置页准确称为权限/连接检查，上传能力无法只读验证时显示“未验证”。

### FR-05 命名变量与路径净化

`renderNamingPattern()` 继续支持全部旧变量：`year/month/mon/day/timestamp/notename/counter/random/filename/basename/ext`；`ext` 保持含点，未知变量原样保留，变量表使用 Map，禁止原型属性读取。新增 `folder/vault/hash/hash8`，变量名匹配改为允许数字，不能继续用 `/[a-z]+/` 漏掉 `hash8`。

- `folder` 是笔记父目录相对库根路径，根目录 `''`，嵌套路径保持中文并统一 `/`；`vault` 来自 `vault.getName()`；`hash` 为最终字节 32 位小写 MD5，`hash8` 取前八位。
- 保留旧 notename 去空白、filename/basename 空白转连字符以及日期格式；原 timestamp 的冒号经净化移除。变量替换不递归展开变量值里的 `{...}`。
- `sanitizeObjectPath()` 同时处理模板产物与主/备 prefix：反斜杠改 `/`，折叠重复分隔符，丢弃独立 `.`、`..` 段（与当前规则一样丢段，不按文件系统向上跳转），移除每段 `< > : " | ? *`、C0/C1 控制字符，修剪首尾 `/`、段尾空格和点；空段删除，净化后再检查禁止段。新 key 不允许残留连续 `..`，普通扩展名中的单点保留。
- 渲染路径无有效文件名时，回退默认 `{notename}-{timestamp}-{counter}`，再次净化；笔记名也为空时使用 `attachment`。校验 COS key 的 UTF-8 长度上限，超限报错并保留原文，不无声截断到可能碰撞的 key。
- 缺省追加真实输出扩展名；模板显式指定与输出不符的扩展名时，统一为实际输出格式（如转 WebP 后不能留下 `.jpg`）。不处理图片时保留旧“模板已有扩展名不重复追加”的行为。
- 保持现有显示名语义：`stripExtension(key.split('/').pop() ?? key)`，例如 `images/目录/a.png` 的 displayName 为 `a`。备份 URL 不参与笔记显示名。非图片链接继续保留 alt，空 alt 用 filename；输出 alt 对反斜杠与方括号做必要 Markdown 转义。

`encodeKeyForMarkdown()` 处理原始 key，保留 `/` 和中文，把 `%`、ASCII 空格、`(`、`)`、`#`、`?`、方括号及其他会破坏链接结构的字符做最小百分号编码；必须先处理字面 `%`，保证原 key 中 `%20` 不被当成已编码空格。签名参数独立处理，不编码整个 URL/query，不对 SDK 已生成路径二次编码或在签名后修改其语义。解析时统一 `decodeURIComponent` 一次，并校验域名、协议、路径边界；对恶意编码分隔符/穿越段拒绝，合法字面 `%` 仍可往返。安全校验要查看原始路径，避免 `new URL()` 先折叠 `..` 后丢失证据。

新 key 使用禁止覆盖语义（COS `x-cos-forbid-overwrite: true`，纳入签名）；若命名产生已存在 key，409 后使用同一计数预留加随机冲突后缀生成新 key，再校验，不能覆盖旧笔记正在引用的对象。固定模板、counter 跨会话重置、同毫秒上传都必须覆盖此场景。不同 SDK/桶版本对此头的支持需集成验收；若无法建立服务端禁止覆盖保证，阻止该上传并提示原因，不能将“先 HEAD 后普通 PUT”当成消除了并发覆盖窗口。已有正确链接与历史 key 不执行净化或重命名。

### FR-06 删除策略与引用保护

保留 `deleteLocalAfterUpload` 总开关，`deleteMode='trash'` 调用 `fileManager.trashFile(file)`，`permanent` 使用 Obsidian 的 `vault.delete(file, true)` 等公开等价 API；若使用 adapter.remove，需保证缓存同步，不直接操作真实文件系统。

设置从 trash 切到 permanent 时弹出明确不可恢复确认；用户取消则不保存模式。每次执行的预演/单篇确认再次说明永久删除；自动上传应在已确认的设置上给出执行提示，不为每张图反复弹确认。导入的永久模式需在本设备首次破坏性执行前确认，不能靠手改 JSON 绕过警告。

`AttachmentCleanup.flush()` 的必要条件：

1. 文件真实扩展名转小写不为 `md`，即使白名单包含 md 或文件名为 `.MD` 也禁止删除，上传附件筛选同样排除笔记。
2. 属于本操作成功项，主 PUT 200 且满足校验设置，或去重对象已验证；备份 abort 失败不具备成功资格。
3. 对应引用在笔记中确实被替换，且已落盘；提交冲突、保存失败、引用找不到都不能删除。
4. 原文件仍存在且当前原始字节 MD5 与 `sourceMd5` 一致，避免上传期间本地内容变化后删掉新版本；不能拿处理后图片 MD5 与原图比较。
5. 当前全库没有剩余本地引用指向该文件。批量延迟到所有笔记收尾后统一扫描；单篇/选区也检查其他笔记，包括排除/备份笔记和当前编辑器文本。metadataCache 未就绪、同名歧义、扫描失败或变更事件使引用快照不可靠时保留文件并提示。

删除前以当前笔记集合版本复查引用扫描，扫描期间出现 modify/create/delete/rename 则重查或保守保留；上传成功项之间按 path 去重。被其他笔记引用的附件可以成功上传并改链，但显示“仍有本地引用，未删除”。删除失败作为清理警告记录，不回滚已正确提交的远程链接；再次运行不重复上传已经远程化的引用。没有对应库内路径的剪贴板/拖拽 File 不进行本地文件删除。

全库检查到删除之间无法与其他插件或跨设备修改建立分布式锁，因此不宣称绝对消除外部竞争。采用本插件互斥、内容复查、版本检测与默认 trash 缩小窗口；任何无法证明安全的情况都选择保留附件。

### FR-07 文件夹与标签排除

`shouldExcludeNote(note, text?, cache?)` 返回 `{excluded, reasons}`。上传入口在读字节/网络之前统一调用；批量计划和执行都复查，用户手动操作遇命中时 Notice“该笔记被排除规则跳过”。下载、体检和全库引用保护不应用排除。

文件夹规则按行 trim，反斜杠归一 `/`，丢弃空行。无通配规则匹配笔记的父目录及祖先目录，确保 `Archive` 匹配 `Archive/a.md` 及其子目录，不匹配 `Archives/a.md`。含通配规则对完整笔记相对路径及每一级祖先目录分别做完整匹配：`*` 匹配同一段零个或多个字符；整段 `**` 匹配零个或多个目录段；不支持 `?`、字符类、否定或 brace expansion，其余正则字符按字面转义。因此 `Templates/*` 可直接匹配 `Templates/a.md`，也匹配 `Templates/sub` 目录进而排除其后代；`**/draft` 匹配根目录及任意层级 draft 文件夹与其后代。编译为路径段匹配器并显式检查目录边界，不用简单 `startsWith()` 或用户正则。

文件夹规则大小写敏感，以免在移动端/不同文件系统上擅自合并不同目录；标签按要求大小写不敏感。`excludedTags` 按逗号/换行拆分、去开头 `#`、去重、小写，`project` 匹配 `project` 与 `project/foo`，不匹配 `projectx`。

优先读取 `metadataCache.getFileCache(note).frontmatter.tags`（字符串、数组）与 `.tags[].tag`。缓存缺失或编辑器有未保存内容时，从当前文本提取：frontmatter 使用 Obsidian YAML 解析能力读取 tags，正文只在非行内代码/代码块/注释区域识别 tag；解析失败不能默认为“无标签”。必要时读文本确认；同步粘贴事件依靠路径规则、缓存和当前 editor.getValue() 判断，无法确定时保留 Obsidian 默认粘贴/拖拽而不拦截，再由后续已排除检查的 create 路径处理。

`manualUploadMode` 的同步判定与原有 `defaultPrevented` 检查保留。排除笔记必须在 `preventDefault()` 前退出，避免图片既没上传又没由 Obsidian 保存。正文/标签缓存随 modify、metadata changed、rename 和规则变更失效；不让每次粘贴扫描全库。自动延迟执行时重新确认当前 note 的排除状态，不能只在 schedule 时判断。

### FR-08 主桶与备份桶

`resolveTargetConfig('backup')` 使用独立 Bucket/Region/Prefix/Domain。未加密时备份两个凭据字段均为空才整体复用主凭据；加密时“有备份密钥”依据 `backupSecretKeyEncrypted`，运行时使用 `CredentialVault` 解密结果，不能因持久化 `backupSecretKey=''` 错判未配置。两种模式都只允许整对凭据复用或整对独立配置，只填一项视为配置错误，避免把两个账号拼起来。启用备份但配置不完整的错误按 `backupFailurePolicy` 进入每项结果，不悄悄跳过。备份域名采用同一 `allowCustomCdnDomain` 开关和 FR-10 校验规则，下载入口仍只识别主桶。

每个资源只执行一次图片处理，主/备均接收同一个 `PreparedAsset`。顺序为主桶去重或 PUT + 验证 → 备份去重或 PUT + 验证 → 生成可提交结果。备份新对象 key 为 `join(backupPrefix, primary.relativeKey)`，明确不包含主 prefix；主桶若复用旧 key，则在已验证该 key 属于主 scope 后移除主 prefix 一次得到 relativeKey。

备份自己的内容去重命中时可以复用备份桶内另一条现有 key，报告记录实际备份 key，不强制再建同路径副本；没有命中时才使用上述相对 key 补传。如果该备份 key 已存在不同内容，报备份冲突，不覆盖、不擅改主链接；主/备有效目标完全相同时验证一次即可计为已存在冗余目标并提示实际没有跨桶冗余，不递归备份。

- `warn`：主成功项允许改链、按条件删本地；报告里新增 `stage='backup'` 警告/失败行，成功数与警告数分别显示。
- `abort`：该资源整体失败，所有对应引用保持原文、本地保留；已成功主对象及索引保留。重跑先复用主对象再重试备份，不能每次失败都新建主对象。
- 取消前已开始的资源按照完整关键链收尾；未开始的资源不补传。每个目标都遵守 FR-01 和独立 FR-02。

warn 模式主链已改写后，再运行批量上传不会主动修复所有已有远程链接的备份失败；报告须说明这一恢复边界，并提供复制失败 key 供后续针对性补备份。FR-08 本次要求的是处理每次资源上传/去重复用时的备份，不新增全桶镜像同步或自动云清理功能。

### FR-09 图片处理管线

`ImagePipeline.prepare(file, options, context)` 仅在有实际处理需求且扩展名属于 png/jpg/jpeg/webp/bmp/avif 时解码；GIF、SVG、tif/tiff（仍属于可上传图片）、其他附件原样通过。所有开关关闭且无尺寸限制时直接保留原字节，避免无意义重编码改变哈希。`watermarkEnabled=true` 但 trim 后文字为空时视为无水印。

具体处理步骤：

1. 首选 `createImageBitmap(Blob)`，不可用时用 `HTMLImageElement` + object URL；解码失败回退原字节并告警一次，finally 释放 URL/bitmap。
2. 按 `scale = min(1, maxWidth>0 ? maxWidth/w : 1, maxHeight>0 ? maxHeight/h : 1)` 等比缩小，结果至少 1×1，绝不放大；绘制到画布，正确处理浏览器支持的图片方向。
3. 选择目标格式：`convertToWebp` 时 WebP，否则保留 png/jpeg/webp；未要求转换的 bmp/avif 若浏览器无法按原格式编码，整条处理回退原图。压缩只对 jpeg/webp 使用 `imageQuality/100`，未启压缩时使用高质量编码；PNG 不伪称质量参数有压缩效果。
4. 在最终尺寸画布上绘水印：短边约 2% 边距、约 4% 字号并限制不越界，白字+暗色阴影，设置 `globalAlpha=watermarkOpacity`，支持四角；绘制后恢复上下文状态。处理顺序中“选择编码格式/质量”是参数决策，真正编码必须在绘制水印之后执行一次，不能编码完才画一个不会进入上传字节的水印。
5. `toBlob()` / OffscreenCanvas 编码后检查 blob 非空、实际 MIME 与预期相符；浏览器把不支持的 WebP 静默变 PNG 也视为失败，整体回退原图。回退必须同时恢复 bytes、filename、extension、contentType，不能只恢复字节。
6. 最终字节产生后计算 MD5，再命名、去重、上传、校验。改变尺寸/质量/水印后的不同结果可产生不同对象；同一对象主备共用最终字节。删除判断始终绑定原文件快照。

动画 WebP/AVIF 有被 canvas 展平的风险：能检测动画容器标记时原样跳过并告警，不能检测时在设置说明该处理限制并由 Hermes 抽查。EXIF/ICC/透明度等经过重编码可能改变，不能宣称无损；JPEG 原图保持无透明底，转 WebP 保留透明通道。

图片处理设置跨平台内部预算（例如同时一个解码任务、最多约 16M 输出像素/估算 64 MiB 单画布，实施时作为常量集中维护），解码前尽可能读取尺寸头。超预算/画布创建失败回退原图且提示未处理；浏览器解码原图本身仍有峰值风险，异常保护不能保证避免所有进程级 OOM，本次以 macOS Obsidian 真实测试库验收为发布门槛；iOS/Android 真机验收范围外、未验证。原图上传仍受网络字节预算约束，不为回退同时保留多份大 ArrayBuffer。

### FR-10 customDomain 校验与 WebCrypto 密钥解锁

#### 10.1 域名策略

`validateCustomDomain(value, target, allowCustomCdnDomain)` 返回规范 origin 或结构化错误；空值返回默认桶域名决策。新保存的非空输入必须显式以 http/https 开头；`new URL()` 解析后只允许 origin，可接受一个根 `/` 并归一移除，拒绝其他 path、query、hash、userinfo、反斜杠和通过点段折叠伪装的路径。不能先把任意尾部 `/` 全删掉再假装路径合法。

hostname 小写比较：默认只允许当前 target 的 `<bucket>.cos.<region>.myqcloud.com`；开启 `allowCustomCdnDomain` 后才允许其他自定义域名，开关旁提示需正确绑定/回源，校验语法不能证明 CDN 配置正确。`cos.<region>.myqcloud.com` 等服务端点在开关开启时也明确拒绝，提示包含 bucket 的例子；带 bucket path 的服务端点同样拒绝。

设置文本保留草稿，blur/保存按钮验证成功才提交，输入中的半个 URL 不写盘；bucket/region/授权开关变更也会重新校验已保存域名。生成任何 URL 时再次校验，非法值只对本次生成降级默认域名并给出一次警告，不改现有笔记。主/备采用同一函数。

`parseConfiguredCosUrl()` 同时验证 http(s)、目标 host/获准 origin、端口边界和解码后的 key。COS 默认域名仅接受默认端口，CDN 按用户授权的完整 origin 匹配，不沿用当前“同 hostname 任意端口都认”的逻辑。当前桶历史链接只要合法就按完整 key 下载/刷新；当前 prefix 只限制去重发现与孤儿列举，不禁止同桶旧 prefix 的合法下载，防止改 prefix 后历史附件无法下载。

PUT、验证、列举始终发往规范 HTTPS COS 桶域名，Authorization 绝不发送到 CDN 或外链图床。CDN 只承担明确配置的对象访问；公有读生成干净 URL，私有链接必须在生成前设置好要签名的路径/query，不能签完随意拼接影响验签的参数。当前 SDK 用“签后替换 origin”实现 CDN，私有 CDN 是否透传 COS 签名取决于回源配置，测试链接预览只保证结构合法，不能承诺签名 CDN 一定可用，交由体检报告真实状态。

“测试链接”用 `buildPublicUrl(target, '示例/hash8-test.png')` 展示结构，不上传、不触发 ListObjects、不把尚不存在的示例说成可达。复制报告和日志统一清除签名 query、Authorization 和敏感响应内容，仍保留 HTTP 状态、COS 错误码、key 与 request-id。

#### 10.2 凭据状态机与解锁流程

`CredentialVault` 状态为 `plain`、`locked`、`unlocking`、`unlocked`、`recoveryRequired`。`isConfigured()` 区分“已保存完整配置（可能锁定）”与“当前有可用明文凭据”，不能因 `secretKey=''` 把加密配置判断为未配置。

1. 启动加载密文后保持 locked，正常注册命令/事件和设置页；不阻塞 onload，不自动联网做凭据连接测试，不在后台打开密码弹窗。
2. 用户首次发起需要签名的上传、下载、刷新、索引构建、权限测试时调用异步 `ensureUploader()` → `ensureUnlocked(reason)`。同一会话并发请求共用一个解锁 Promise，弹窗展示需要的主/备账号，不为每个 worker 弹一次。
3. 输入主密码后用保存 salt/iterations 经 PBKDF2-SHA-256 派生不可导出 AES-GCM-256 密钥，iv 与密文进行认证解密。主桶与独立备份密文可使用不同随机 salt/iv，同一主密码分别派生。
4. 错误密码/损坏密文提示解锁失败，维持 locked，**不发送任何签名/对象请求**；用户取消本次用户任务则报告取消，自动任务只提示需要解锁并保留原文/本地文件。无需密钥的公开链接体检仍可执行。
5. unlocked 后凭据仅在 `CredentialVault` 会话对象与 COS 实例内使用，持久设置的 SecretKey 字段仍为空。`getCredentials(target)` 返回短生命周期对象，不把明文回填 `plugin.settings`，不打印完整 SDK 异常对象。
6. 自动粘贴/拖拽发生在 locked 状态时，优先保留 Obsidian 默认本地附件流程并提示解锁，不先 preventDefault 再因弹窗取消丢文件；create 自动上传暂缓，使用 `pendingLockedUploads` 记录源路径与当时笔记路径。用户完成显式解锁后仅重试文件仍存在、原笔记仍有对应本地引用、未被排除且非 manual 的任务，不跟随当前活动文件串写其他笔记，也不启动全库补上传。
7. 设置/启用主密码需输入两次一致的非空密码，先加密全部独立 SecretKey、生成全新 salt/iv，再一次保存候选设置。修改密码必须验证旧密码，全部解密并用新随机 salt/iv 重新加密，整批保存成功才切换；中途失败保留旧密文与旧状态。
8. 修改已加密 SecretKey 时通过专用方法重新加密，不能走当前通用文本框 `onChange => settings[key]=明文`；密码框不把已解锁密钥展示出来。解锁后需要再次输入主密码以更新密文时给出明确用途，不复用旧 iv。
9. 清除主密码必须验证当前密码，并明确确认将主/独立备份 SecretKey 写回明文、清空对应密文且 `encryptSecretKey=false`。保存失败保留原加密配置。仅锁定会话不改变加密设置。
10. 用户手动锁定、插件卸载、密文/凭据配置变化时销毁 COS 实例与会话引用；运行中的操作停止新调度并按取消规则收尾。主密码只存会话内存，或在派生后释放，任何情况下都不写 data.json、localStorage、索引、日志、报告。

`PBKDF2_ITERATIONS=210000`，不因移动端速度慢降级；显示解锁中并禁用重复提交。验证 iv/salt 长度、base64、迭代数为有限整数，接受范围 210000–2000000（`MAX_PBKDF2_ITERATIONS`）；异常参数作为数据错误拒绝，避免导入损坏数据导致长时间卡死。AES-GCM 使用固定用途/目标角色作为 AAD，防止主/备密文误交换；算法与 AAD 规则由 settingsVersion 固定。凭据/账号变更应使旧上传器失效，即使新初始化失败也不能继续向新配置的桶发送旧账号签名。

`crypto.subtle` 或安全随机数缺失时阻止开启加密/解密并说明环境原因，不自制弱加密、不自动回写明文。SecretId 按需求继续为字符串，通常不加密；不能声称此方案能隐藏已获系统权限者、正在运行的插件或内存中的凭据。JavaScript 无法保证物理内存清零，lock 的保证是丢弃可访问引用与阻断后续使用。

### FR-11 当前笔记仅图片命令与解析复用

新增 id `upload-current-note-images-to-cos`、中文名“上传当前笔记图片到 COS”。回调先取并固定 `workspace.getActiveFile()`；无活动文件或扩展名不是 md 时 Notice 后退出，不启动索引/网络；上传期间切换标签不把结果写到新活动笔记。

调用 `NoteTransfer.uploadNote(note, {mode: 'images-only', includeExternalImages: false})`，共用 FR-03 的解析/提交、FR-07 排除、FR-09 图片准备、FR-01 校验、FR-02 去重、FR-05 命名、FR-08 备份和 FR-06 删除；不复制第二套正则或专用上传器。

统一解析器的约定：

- wiki 支持 `![[目录/中文（版本）,图(1).png|300]]`、别名及普通 `[[...]]`；Markdown 支持图片/普通附件、`<含空格路径>`、标题、转义括号和平衡半角括号，全角括号视作普通文字。结果按源码位置排序，跳过 fenced code、inline code 和 HTML 注释，避免修改示例代码。
- 本地路径经一次安全解码、去真实链接锚点后交给 `resolveLocalAttachment()`。优先 metadataCache 标准解析，其次库路径/笔记相对路径；只有不含目录的单文件名且候选唯一时才允许全库同名回退。`子目录/a.png` 找不到时不能擅自上传另一目录 `a.png`。不使用 `image-matching.ts` 的宽松比较。
- 图片与附件以解析到的 `TFile.extension` 为准，使用现有集合 png/jpg/jpeg/gif/webp/bmp/svg/avif/tif/tiff，大小写不敏感；`![[doc.pdf]]` 虽然语法上带 `!`，仍是非图片附件。普通本地链接指向实际图片时按现有图片格式处理，不能因没有 `!` 把真实图片判为 PDF 类附件。
- FR-11 先要求本地引用，再过滤 `kind==='image'`；跳过 PDF/音视频/压缩包、所有外部 URL、现有 COS 图片和 Markdown 笔记。选区外文本及所有非图片引用逐字保留。显示名、图片宽度沿用共用 builder。

三个入口保持区别：当前图片命令仅当前笔记的本地图片；文件树右键“上传笔记内本地附件到 COS”处理该笔记图片及启用白名单附件；全库命令处理所有符合范围的笔记。当前右键/全库已有外链图片转存路径保留为明确的 `includeExternalImages=true` 兼容选项，并在预演中单列数量/未知体积；FR-11 与选中本地链接入口始终关闭它。外链抓取只沿用无凭据 GET，绝不携带 COS 密钥/Authorization；“COS 下载”识别仍仅面向当前配置，二者不能混为一个域名放行规则。

## 5. 测试计划与每 FR 用例清单

### 5.1 测试组织与替身扩展

每个 FR 的纯函数单元测试与涉及写入/删除的插件集成测试一起交付。复用 `tests/helpers/env.ts`，增加 `vault.process()`、`vault.delete()`、adapter 读写/rename/exists、`TFile.stat`、`vault.getName()`、metadataCache tags/事件、可变文本 Editor transaction、MarkdownView.save、多笔记/多视图与真实路径解析。`process()` mock 应比较并更新 Map，save mock 可延迟/失败，不能只断言函数“被调用”。

`tests/mocks/uploader.ts` 返回明确 key/hash/verification/source/backup；网络 mock 按 method+key+分页参数路由，避免当前“所有请求统一 200、空头、零字节”的替身掩盖新校验。扩大 `FakeTextComponent` 支持 password 输入，弹窗 mock 支持预演/解锁/取消事件，索引使用内存 adapter。Node `crypto.webcrypto` 只在测试 polyfill 使用，产品代码不引入 Node 模块。

并发/取消测试用 deferred Promise 精确控制完成顺序，记录最大在途数；使用 fake timers 测 500 ms 自动重试与进度节流，不依赖 sleep 或固定十次微任务来碰运气。`UploadResult`/引用 DTO 变化后更新断言；产品默认 `verifyAfterUpload/dedupeByHash=true` 必须有默认集成用例，不能全局关掉开关以让原有测试继续通过。

### 5.2 FR 覆盖矩阵

| FR | 测试文件（已有文件扩展或新增） | 必须覆盖的用例 |
| --- | --- | --- |
| FR-01 | `tests/object-verifier.test.ts`、`tests/uploader.test.ts`、`tests/plugin-sync.test.ts` | PUT 200→HEAD 长度/MD5 相同；长度不符；普通 MD5 不符；头大小写/ETag 引号/弱 ETag；HEAD 不支持→一次完整 GET；分片 ETag 回读成功/失败；网络/403/404；零字节；关闭校验仍要求 PUT 200；失败不得改链/删本地；下载长度、MD5 校验失败不 createBinary；无摘要明确失败；下载校验关闭行为 |
| FR-02 | `tests/hash.test.ts`、`tests/dedupe-index.test.ts`、`tests/uploader.test.ts` | MD5 标准向量/分块边界；同内容不同名/不同篇/新实例新会话只一次 PUT；ListObjects 多页重建旧对象；分片对象同大小候选回读；命中重签 URL；命中强制校验；404/损坏候选回退新 PUT；scope/prefix 边界与主备隔离；单航班并发同 hash；仅实际 PUT 增 counter；403 降级且提示；TTL 内不反复列举、过期重建；取消分页/重复 marker/索引损坏/落盘失败；关闭去重恢复实际上传；dedupedCount 与引用数区分 |
| FR-03 | `tests/batch-runner.test.ts`、`tests/note-committer.test.ts`、`tests/plugin-sync.test.ts`、`tests/plugin-lifecycle.test.ts`、`tests/modal.test.ts` | 至少两篇各多链接；预演/仅预演零上传零写入零删除零 counter；未知体积；并发 1/3/8 与非法值归一；篇内顺序、篇间并发；含 wiki 子目录/中英文括号/逗号/空格；成功项一次写入且失败项逐字保留；未开始/在途/提交时取消；失败/取消统计守恒；文本变化与多个入口冲突；vault.process/save 失败不删；下载路径冲突与暂存回滚；下载 create 不触发回传；重跑不传已远程化引用；确认文案三删除模式与校验关闭；报告复制/手动复制/关闭只结算一次 |
| FR-04 | `tests/link-checker.test.ts`、`tests/plugin-lifecycle.test.ts` | 重复引用与唯一 URL/对象分开计数；原 URL 200/404/网络错误/HEAD 403 后 GET 200；过期签名不能刷新后判健康；206 单列；外域忽略、获准 CDN 纳入；全库含排除/备份笔记；孤儿 key/size/总量、多页；403 不阻断主报告；取消/读取失败/分页失败标记不完整；零本地/云写删；签名 query 脱敏 |
| FR-05 | `tests/naming.test.ts`、`tests/domain-policy.test.ts`、`tests/uploader.test.ts`、`tests/attachment-links.test.ts` | 旧全部变量、month/mon、含点 ext、未知变量/原型名；folder 根/嵌套与 vault；hash/hash8 使用最终 MD5；反斜杠/非法字符/控制字符/点段/连续点/空段/空模板回退；prefix 净化；真实输出扩展名；超长 key；空格/括号/中文/百分号/# 的编码往返且不双编码；签名 query 不损坏；固定名/同毫秒/跨会话 counter 碰撞不覆盖；displayName 与宽度/alt 转义 |
| FR-06 | `tests/attachment-cleanup.test.ts`、`tests/plugin-sync.test.ts`、`tests/settings.test.ts`、`tests/plugin-editor.test.ts` | 关闭/trash/permanent；设置确认取消不保存，导入永久设置执行前确认；上传/验证/提交失败不删；去重有效可删、失效不可删；md/MD 永不删；部分失败仅成功源有资格；多引用只删一次；跨篇共享/排除篇仍引用/选区剩余引用不删；源文件改变/引用扫描失败/变更期间不删；保存失败保留；删除失败警告；已不存在文件幂等；剪贴板无本地路径不删 |
| FR-07 | `tests/exclusion-rules.test.ts`、`tests/plugin-editor.test.ts`、`tests/plugin-sync.test.ts` | Archive/Archives 边界；Templates/*、**/draft 根/深层/glob 字面特殊字符；路径分隔符；frontmatter 字符串/数组、正文 tag、嵌套 project/foo、大小写与 projectx；缓存缺失/过期、未保存文本、YAML 异常；粘贴/拖拽排除时不 preventDefault；create 执行前复查；右键/选区/当前命令/批量全入口跳过且无请求写删；dry-run 排除统计；下载和体检不受影响 |
| FR-08 | `tests/uploader.test.ts`、`tests/plugin-sync.test.ts`、`tests/dedupe-index.test.ts` | 主备成功与相同字节；主失败不传备；备份 key 不含主 prefix；两凭据空复用/独立凭据/只填一项错误；主命中备未命中补传；备命中不 PUT；备校验失败 warn 可改链删本地但报告警告，abort 原文原文件；abort 重跑复用主对象；备份 key 内容冲突不覆盖；主备相同有效目标；备份域名错误降级；并发总限制；下载只主桶 |
| FR-09 | `tests/image-pipeline.test.ts`、`tests/uploader.test.ts` | 全关原字节与哈希不变；六类可处理位图；GIF/SVG/TIFF 跳过；尺寸 0/单边/双边/不放大/最小1px；JPEG/WebP 质量参数与 PNG 不伪压缩；WebP MIME/扩展名同步；bmp/avif 原格式不支持回退；四角水印/透明度/空文字；水印在最终编码前；解码/toBlob空/错误MIME/画布预算失败完整回退且一条警告；清理 bitmap/object URL；动画检测；处理后 MD5 参与命名/去重/校验，主备只处理一次 |
| FR-10 | `tests/domain-policy.test.ts`、`tests/credential-vault.test.ts`、`tests/settings-store.test.ts`、`tests/settings.test.ts`、`tests/plugin-lifecycle.test.ts` | 空/默认域名/大小写/http/单根斜杠；服务端点即使开 CDN 也拒绝；无协议/path/query/hash/userinfo/反斜杠/原始点段拒绝；CDN 未授权/授权/端口；保存拦截与运行时降级；预览无上传；AES-GCM 往返、随机 salt/iv、错误密码/损坏密文/AAD互换失败、迭代边界；旧明文迁移；主备 data.json 无明文；解锁并发只一个弹窗、取消/错误零凭据请求；启动不阻塞且锁定不测试连接；主密码设置/变更/清除先验旧密码；保存失败仍旧密文；加密模式改 SecretKey 不落明文；WebCrypto 缺失；锁定/卸载/配置切换清理实例；日志/报告脱敏 |
| FR-11 | `tests/plugin-current-images.test.ts`、`tests/attachment-links.test.ts`、`tests/plugin-lifecycle.test.ts` | 活动笔记含 wiki 图片/Markdown 图片/普通图片链接/PDF/音视频/外部图片/COS 图片，仅本地真实图片变化；![[doc.pdf]] 不因 ! 被视为图片；PNG大小写/全部原有图片扩展名；复杂子路径和同名歧义；无活动/非md/排除笔记零上传写删；切换活动文件仍写原笔记；图片去重/处理/备份/校验/删除共用结果；其他附件和选区外文本逐字保留；新命令注册且旧两个批量 id 保留 |

### 5.3 Hermes 执行与验收门槛

每个实施提交由 Hermes 执行相应用例及必要构建；最终完整执行 `pnpm test`、`pnpm build`，记录执行环境、日志与失败修复结果。按既有覆盖工具比较源码覆盖率，不降低原有行为覆盖；新增 FR 必须有能证明结果的单测，不能只断言调用次数。

真实 COS 使用测试前缀与可控对象，由 Hermes 验证普通 PUT ETag、分片回读、ListObjects XML/分页、缺少 ListBucket 但可 PUT/GET、私有 GET/HEAD 签名、公有读 URL、禁止覆盖头、CDN 回源与备份权限。插件本身不执行测试对象自动删除，清理测试前缀由验收人员另行处理。

本次仅在 macOS Obsidian 真实测试库抽查图片解码/WebP/水印/方向、解锁耗时、取消响应、剪贴板复制失败回退、永久删除警告和 trash 行为。以需求给出的约 600 篇/2000 引用规模进行 mock 压测与真机抽查，记录峰值在途请求、内存和 UI 响应，不把 jsdom 通过等同于真实 canvas 支持。iOS/Android 真机抽查属于范围外、未验证，不作为本次发布门槛。

旧库验收先完整备份，使用独立 id 并避免与上游同时自动上传；确认旧 data.json 加载、现有 1917 处合法 COS 引用不被无故改写，保留其原始字符串/位置清单供复核。现有“1837 对象、全部 200”是需求提供的历史基线，最终实际状态由 Hermes 重新检查，本文不声称已访问真实库或云桶。

## 6. 分阶段实施顺序与提交切分

每个提交保持类型完整与测试可运行；代码、相应单测、必要的 mock 更新一起提交。以下为后续提交建议，本轮不创建提交。

| 阶段/建议提交 | 内容与依赖 | 阶段完成标准 |
| --- | --- | --- |
| 0 `docs: define custom uploader design` | 本文；固定实现边界、统计口径与待验收风险 | 仅 DESIGN 变更可审阅 |
| 1 `refactor: introduce typed settings and transfer contracts` | types、settings-store、旧配置迁移、模块接口、基础 mock；必要默认值先进入设置 | 旧配置不丢字段，密文异常不被覆盖，原入口仍工作 |
| 2 `fix: unify attachment parsing and safe note commits` | 统一解析器/文件解析、位置替换、note锁、落盘确认、删除资格模型，先修复杂路径与误删保护；FR-03/06/11 公共基础 | 子目录回归、写入失败保留本地、共享引用不删；旧单篇/选区/自动入口接上同一逻辑 |
| 3 `feat: validate COS domains and unlock encrypted credentials` | FR-10；域名策略、凭据状态机、完整主备加密、设置安全控件 | 非法域名不生成错误链接，主备密钥不落明文，锁定零签名请求 |
| 4 `feat: add browser image preparation and safe naming` | FR-09、FR-05；MD5 库与 hash、图片管线、变量、净化、真实格式、禁止覆盖 | 最终字节唯一来源、回退完整、模板与编码测试通过 |
| 5 `feat: verify COS object transfers` | CosClient、FR-01；签名传输、HEAD/GET 校验、下载校验、错误脱敏 | 校验失败不改链不删；各种 ETag 与下载损坏覆盖 |
| 6 `feat: persist verified dedupe indexes and backup uploads` | FR-02、FR-08；索引持久化/分页/取消/权限降级、主备上传策略 | 新会话可复用、并发无重复已知上传、主命中可补备份、warn/abort明确 |
| 7 `feat: add exclusion rules and current note image upload` | FR-07、FR-11；所有入口接入统一过滤与命令 | 排除不吞粘贴；当前命令只改本地图片，PDF/外链保留 |
| 8 `feat: add cancellable batch plans and reports` | FR-03 完整交付；调度/预演/取消/汇总、FR-06 UI 文案/确认、下载 create 抑制 | 两方向批量、多篇部分成功、取消与冲突测试通过，统计口径统一 |
| 9 `feat: add read-only COS link health reports` | FR-04；原 URL 可达性、孤儿检测、权限报告 | 全库只读、403 独立降级、不完整扫描不误报孤儿 |
| 10 `release: package custom uploader 1.2.0 and document acceptance` | manifest/package/versions/README/IMPLEMENTATION；完善设置分组、所有 FR 对照与真机问题修正 | Hermes 完整 test/build、部署/冒烟日志，Codex 复核无阻塞项 |

FR-06 的删除资格应在阶段 2 就先落地，不能等新增功能全部完成才加保护；图片处理先确定最终字节，去重才能使用正确 hash；域名与凭据先有安全边界，再接入新网络路径。若阶段内分多提交，每个提交保留相同安全不变量，不临时引入“先删后改链”或“命中索引直接成功”。

## 7. 兼容性、移动端与未决风险的验收处理

### 7.1 必须保持的兼容性

- 独立发布：manifest id=`tencent-cos-uploader-custom`，name=`Tencent Cloud COS Uploader (Custom)`，version=`1.2.0`，minAppVersion=`1.6.6`，isDesktopOnly=`false`；旧插件数据和源码不被自动覆盖。
- 旧设置字段名称/类型保留，默认命名模式与 `manualUploadMode` 不变；新增字段提供默认值。域名校验、路径净化、禁止覆盖属于明确需求/安全行为变化，应在 README 给出旧无协议/CDN 配置的修复步骤。
- 图片仍输出 `![displayName](url)`，PDF 等仍输出普通链接，保留宽度 `*N` / wiki `|N`；已合法的历史 COS 链接不因升级、索引构建或设置保存批量重写。有效期刷新只在显式操作且属于当前配置的完整 key 上执行。
- 批量同步继续跳过 `-backup.md`，下载扫描全部笔记；上传排除不影响下载/体检/本地引用保护。既有外链图片转存能力保留，FR-11 明确关闭。
- 私有桶每次复用重新签名，遵守原 expiration 字段；签名 URL 本身不是长期稳定链接，过期仍需显式刷新，缓存不延长授权期限。

### 7.2 移动端实现约束

以下运行时兼容性要求继续保留；本次 macOS 发布验收不包含 iOS/Android 真机验收，未验证移动端行为。

- 产品运行时仅用 Obsidian API、`requestUrl`、WebCrypto、TypedArray、Blob/File、浏览器画布与 URL API；不得引入 Node 的 fs/path/crypto/buffer、Electron、原生模块、子进程。构建工具与测试可使用 Node，但要检查产物没有意外打入运行时依赖。
- `spark-md5` 使用增量 ArrayBuffer 路径，块间检查取消并让出事件循环；主/备复用字节，避免多份完整复制。图片解码全局限 1，网络并发依设置，大文件按内存预算降低同时在途数而不超过用户上限。
- `vault.process()` 在当前类型声明标注自 1.1.0、`TextFileView.save()` 自 0.10.12，早于最低 1.6.6；仅使用这些公开 API，不能因安装了 latest 类型而无意调用更高版本才有的接口。安装的 Obsidian latest 类型并不能替代最低版本运行验收。
- 不要求 OffscreenCanvas/createImageBitmap/剪贴板都可用，逐一能力检测并回退；WebCrypto 缺失时只阻止加密相关操作，明文模式保持原有能力，绝不悄悄关闭已有加密。
- 锁屏、切后台、应用被系统终止不保证后台任务继续；已落盘笔记是恢复边界，未提交引用保留原文，重启通过索引/分页重建重试。退出时不要依赖一个必定会 await 的异步 onunload 完成所有写盘。
- 进度弹窗、按钮和报告用 Obsidian 公共组件，触控可点击取消；图片拖拽缩放继续只在桌面注册，与上传前图片处理无关。长报告虚拟化/分页展示，复制失败可选中文本。

### 7.3 风险、边界与发布阻塞项

| 风险或平台边界 | 处理策略与验收要求 |
| --- | --- |
| 无 ListBucket 权限或索引 TTL 内出现其他客户端的新对象 | 已知对象跨会话去重仍可用；未知旧对象发现降级并明确提示。若要求全桶零重复，需授权列举并完成/刷新索引，不能用本地缓存宣称强一致 |
| ETag 非 MD5、对象无独立摘要、超大回读 | 按 FR-01 回读或明确失败，保护本地原文。本次 macOS 真实测试库的分片与体量测试不通过则阻塞对应校验路径发布；移动端体量实测范围外、未验证 |
| requestUrl 无可靠物理取消/流式体积限制 | 保证逻辑停止调度、等待关键链收尾；显示取消中，禁止迟到回调另写笔记。不能承诺瞬间终止网络流量 |
| 编辑器保存与磁盘、跨笔记/远端无法形成全局事务 | 每篇一次提交、冲突保留、本地删除后置；保存失败/跨插件变化保留附件，报告已上传未提交结果，不宣称整库原子事务 |
| 永久删除与其他插件/设备并发产生剩余引用 | 默认 trash，提交后全库引用与源字节复查，异常不删；永久删除明确警告与执行前确认，真机验证 |
| SDK 签名、response 参数、禁止覆盖头、私有 CDN | 各路径有集成验收；不能发送 Host 头，不能把签名/密钥发任意域名。禁止覆盖不确定时拒绝冲突，不能盲 PUT |
| 移动端 canvas 输出/动画/超大图片、PBKDF2 耗时 | 能力探测、预算、回退与可见告警；PBKDF2 不降强度；本次发布条件仅为 macOS Obsidian 真实测试库验收；iOS/Android 真机范围外、未验证，保持既有全局限流与预算代码 |
| 备份 warn 后主链已经提交 | 清楚报告备份失败且不冒充双桶成功；不自动全桶追补、不自动删除 COS。abort 模式重跑可复用主对象继续备份 |
| 新功能使原测试的结构/调用顺序断言失效 | 保留行为覆盖并按新语义更新，增加端到端安全断言；最终 Hermes 运行日志和 Codex diff 复核共同确认，本文不代替实测 |

后续 `docs/IMPLEMENTATION.md` 应逐条记录 FR→函数/文件→测试→Hermes 实测结果，特别注明降级路径和未通过项目。任何“校验失败却删本地”“错误域名仍生成链接”“去重命中不验证”“密文模式写出明文”“取消后另起写入”“不完整扫描发布确定孤儿清单”均作为阻塞问题处理。
