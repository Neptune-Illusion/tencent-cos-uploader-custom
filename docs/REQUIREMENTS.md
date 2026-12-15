# Tencent Cloud COS Uploader（自用增强版）需求文档

- 版本：v1.0（2026-12-15）
- 基线：上游 `obsidian-link/tencent-cos-uploader` v1.0.5（MIT），源码位于本仓库 `main` 分支
- 目标产物：独立插件 `tencent-cos-uploader-custom`（manifest id 与上游不同，避免社区市场更新覆盖）
- 协作者：本文档是 Codex 的唯一需求依据；策略/编码由 Codex 完成，环境、构建、测试执行、部署、验收由 Hermes 完成；最终由 Codex 复核结果

---

## 1. 背景与已确认事实

当前 `D:\Working` 库有 552 篇笔记，图片已全部迁移到腾讯云 COS 桶 `image-1314357295`（ap-beijing），共 1917 处 `![displayName](https://image-1314357295.cos.ap-beijing.myqcloud.com/<key>)` 引用、1837 个唯一对象，全部 HTTP 200。

现版插件（v1.0.5，源码 `src/`，约 2000 行 TS，`tests/` 约 3000 行 vitest）是纯客户端实现：Obsidian 插件内用 `cos-js-sdk-v5` + `requestUrl` 直接 PUT/COS 签名，本地改写笔记链接，删除本地文件通过 `fileManager.trashFile()`。

实际使用中已确认的缺陷（本次必须修复）：

1. 批量命令弹窗文案写「不会删除本地文件」，但代码实际调用 `deleteLocalAttachments` 并按 `deleteLocalAfterUpload` 删除，文案与行为相反。
2. 带子目录路径的 wiki 嵌入 `![[_resources/子目录/xxx_MD5.jpg]]` 在批量同步中会被漏掉（不识别/不替换），但本地文件仍可能被移除，产生断链。
3. `customDomain` 没有校验：填成服务端点 `https://cos.ap-beijing.myqcloud.com`（缺 bucket）时所有生成链接 404。
4. 无 MD5 去重：同一张图重复上传会生成多个 COS 对象（文件名带时间戳+计数）。
5. 批量串行、无进度条、不可取消、无 dry-run、失败无汇总清单。
6. `secretId` / `secretKey` 明文存储在 `.obsidian/plugins/<id>/data.json`。

## 2. 总体约束

- 保持与上游设置结构向后兼容：现有 `data.json` 字段名、类型不变；新增字段全部提供默认值。可直接把当前 `tencent-cos-uploader/data.json` 复制到新插件目录使用。
- 保持现有链接格式不变：图片 `![displayName](url)`，非图片附件 `[filename](url)`；公有读 URL 规则保持 `customDomain || https://<bucket>.cos.<region>.myqcloud.com/<key>`（但 customDomain 需通过校验）。
- 桌面端 + 移动端（iOS/Android）均可运行：不使用 Node 专有 API（`fs`/`path`/`crypto`/`buffer` 等）；哈希/加密用纯 JS 或 WebCrypto；文件读写走 Obsidian API / `requestUrl`。
- TypeScript 严格模式；不降低既有测试覆盖；每个 FR 至少新增对应单元测试。`pnpm test`、`pnpm build`（tsc + esbuild）必须通过。
- 所有破坏性操作必须幂等、先校验后改写/删除；失败时保留本地文件与原文，不做半成品修改。
- 不自动删除 COS 对象；只有 FR-04 列出孤儿对象，由用户自行处理。
- UI 文案沿用简体中文；错误信息可定位（含 HTTP 状态/原因）。
- 不改变插件原有的自动上传触发语义（`manualUploadMode` 仍控制粘贴/拖拽是否自动上传），除 FR-07 排除规则与新增选项外。

## 3. 新增设置项（默认值）

> 名称最终可按上游风格微调，但字段必须持久化在 `data.json` 且带默认值；兼容旧数据。

| 字段 | 类型 | 默认 | 归属 |
|---|---|---|---|
| `verifyAfterUpload` | boolean | `true` | FR-01 |
| `dedupeByHash` | boolean | `true` | FR-02 |
| `batchConcurrency` | number (1–8) | `3` | FR-03 |
| `excludedFolders` | string（每行一个，支持前缀与 `*` 通配） | `''` | FR-07 |
| `excludedTags` | string（逗号或换行分隔，可带或不带 `#`） | `''` | FR-07 |
| `deleteMode` | `'trash' \| 'permanent'` | `'trash'` | FR-06 |
| `enableBackupBucket` | boolean | `false` | FR-08 |
| `backupBucket` / `backupRegion` / `backupPrefix` | string | `''` | FR-08 |
| `backupSecretId` / `backupSecretKey` | string | `''`（空=复用主账号密钥） | FR-08 |
| `backupCustomDomain` | string | `''` | FR-08 |
| `backupFailurePolicy` | `'warn' \| 'abort'` | `'warn'` | FR-08 |
| `compressImages` | boolean | `false` | FR-09 |
| `imageQuality` | number (1–100) | `85` | FR-09 |
| `convertToWebp` | boolean | `false` | FR-09 |
| `maxImageWidth` / `maxImageHeight` | number（0=不限） | `0` | FR-09 |
| `watermarkEnabled` | boolean | `false` | FR-09 |
| `watermarkText` | string | `''` | FR-09 |
| `watermarkOpacity` | number (0–1) | `0.35` | FR-09 |
| `watermarkPosition` | `'top-left' \| 'top-right' \| 'bottom-left' \| 'bottom-right'` | `'bottom-right'` | FR-09 |
| `allowCustomCdnDomain` | boolean | `false` | FR-10 |
| `encryptSecretKey` | boolean | `false` | FR-10 |
| `secretKeyEncrypted` | `{ ciphertext, iv, salt, iterations } \| null` | `null` | FR-10 |

## 4. 功能需求

### FR-01 上传后校验（先校验，后改链/删除）

- 每个对象 PUT 成功后、改写任何笔记前，校验已上传对象：
  - 用 `HEAD` 或小范围 `GET` 请求校验对象存在且 HTTP 200；比较 `Content-Length` 与本地待上传字节长度一致。
  - 比较对象 ETag 与上传字节的 MD5 一致（COS 简单 PUT 的 ETag 为 MD5；若因分片上传等原因 ETag 不等于 MD5，至少要求长度一致且 GET 回读内容 MD5 一致，可对 ≤ 当前文件大小回读一次；实现策略由 Codex 给出并记录）。
- 校验失败：不修改笔记、不删除本地文件，记录失败并上报（单文件 Notice + 批量失败清单）。
- `verifyAfterUpload=false` 时跳过校验（保留旧行为快速上传）。
- 下载方向（COS → 本地）同样校验：下载字节长度与 MD5 写入前校验文件完整性（如对象响应头带 ETag/MD5）。
- 验收：单测覆盖成功、长度不符、MD5 不符、网络异常四种路径；失败路径下笔记内容与本地文件均保持不变。

### FR-02 按 MD5 去重

- 上传前计算待上传字节的小写 hex MD5。
- 开启 `dedupeByHash` 时：若目标桶（及主前缀范围）已存在**相同 MD5** 的对象，则复用已有对象，不再上传新对象；生成的链接指向已有对象的 key（公有读直接用域名+已有 key；私有桶为新 key 重新生成签名 URL）。笔记里的 displayName 使用已有 key 去掉扩展名（与插件现有格式一致）。
- 去重索引需跨会话有效：可采用「持久化 hash→key 索引 + 首次/未命中时 ListObjects 分页构建」之类的策略（由 Codex 设计并在 DESIGN.md 说明，注意移动端性能与取消）。索引失效/桶中对象被删时，命中对象仍需经 FR-01 校验后使用，校验失败则回退为正常上传新对象。
- 新上传对象 key 仍按现有命名模板生成，不强制内容寻址；因此 `{counter}` 计数只在真正上传时递增（去重复用不递增）。
- 去重命中需在批量/单文件结果中可统计（`dedupedCount`）。
- 备份桶（FR-08）各自维护去重；若主桶命中而备份桶无该对象，需把字节补传到备份桶并校验。
- `dedupeByHash=false` 时恢复旧行为。
- 验收：同内容两次上传（不同笔记、不同文件名、不同会话）第二次不上传且 URL 指向第一次对象；桶内对象数不增；再次上传同内容仍可得到有效 URL。

### FR-03 批量操作增强

适用于命令「批量同步库内附件到 COS」与「批量下载 COS 附件到本地」。

- **预演（dry-run）**：执行前弹窗显示预估：将处理笔记数、本地引用数（待上传）/ COS 引用数（待下载）、去重命中数（能预判时）、字节总量、将被排除的笔记数、预计处理文件数；用户确认后才执行；提供「仅预演」选项。
- **并发控制**：上传/下载并发数取 `batchConcurrency`（1–8，默认 3）；同一篇笔记内链接按顺序处理，笔记整体一次写入（仅当该篇全部成功或部分成功时按成功项一次性改写；失败项保留原文）。
- **进度与取消**：执行中显示持续更新的进度（已处理/总数、成功/失败/去重命中，可用 Notice 或进度弹窗，需支持取消按钮）；取消后立即停止调度新任务、等待在途写入收尾，并弹出汇总（已成功/已取消/失败）。不得留下半篇被改写的笔记。
- **失败清单**：结束时汇总弹窗列出失败项（笔记路径、引用原文/对象 key、错误原因），支持复制到剪贴板；成功/去重/失败计数。
- **可恢复**：失败项未改写、本地文件未删除，因此再次运行同一命令自然重试；不得重复上传已成功且已改为 COS 链接的项。
- 批量同步前正确识别 `![[...]]`（含子目录路径、全角/半角括号、逗号、中文文件名）与 `![](...)` 本地链接（修复已确认缺陷 #2）。
- 修正批量确认弹窗文案：明确写出「按当前设置，上传成功并校验通过后会将本地附件移入回收站/永久删除/不删除」，与真实行为一致（缺陷 #1）。
- 批量下载保持「只下载当前 COS 配置生成的链接」语义，不删除 COS 文件；下载前校验（见 FR-01）。
- 验收：≥2 篇包含多链接的模拟笔记在 mock 上传器下测试：dry-run 不改文件；取消后无半成品；单篇内一处失败时其余成功项可写入/失败项保留；并发数生效；失败统计正确。

### FR-04 COS 链接体检命令

- 新增命令「检查 COS 链接（体检）」（命令 id 如 `check-cos-links`），扫描全库 Markdown：
  - 提取所有指向当前配置（桶域名或通过校验的 customDomain）的图片/附件链接（去重统计引用数与唯一 URL 数）。
  - 对唯一 URL 逐个做可达性检查（HEAD 优先，失败回退 GET；并发受限，可取消；报告进度）。
  - 汇总：总链接数、唯一对象数、200 数、失败清单（状态码/错误 + 所在笔记路径:行号或链接原文）。
- 孤儿对象检测（可选开关/第二步，需要 ListObjects 权限）：分页列出当前 bucket+prefix 下对象，与全库引用 key 集合求差，列出未被任何笔记引用的对象（key、大小、总数、总字节）；遇到 403 给出明确提示（缺少 ListBucket 权限），不影响链接体检主流程。
- 只读：不自动修改/删除任何笔记或 COS 对象。
- 结果以弹窗/Modal 呈现，支持复制报告。
- 验收：模拟 200/404/网络错误/孤儿/无权限场景的测试。

### FR-05 命名模板扩展与路径安全

- 在现有变量（`{year}` `{month}`/`{mon}` `{day}` `{timestamp}` `{notename}` `{counter}` `{random}` `{filename}` `{basename}` `{ext}`）基础上新增：
  - `{folder}`：笔记相对库根目录的所在文件夹路径（如 `Resources/MetaERP操作手册/操作手册`）；根目录为空字符串。路径分隔符统一 `/`。
  - `{vault}`：当前库名称。
  - `{hash}`：待上传字节的完整小写 MD5；`{hash8}`：前 8 位。
- 模板渲染后必须净化：去掉 `.`/`..` 段、去掉各段中 Windows/macOS/COS key 非法字符（`<>:"|?*` 及控制字符；冒号是否保留可按现有链接兼容策略决定，但不得产生 `..`）、折叠多余 `/`、去除首尾 `/`；空段删除。净化失败时回退默认模板 `{notename}-{timestamp}-{counter}`。
- 生成的 displayName 仍为 key 去掉扩展名（保持与现有笔记一致）。
- Markdown 链接中的 key 若含 ASCII 空格、`(`、`)` 等会被 Markdown 解析破坏的字符，必须做最小百分号编码（空格→`%20`，`(`→`%28`，`)`→`%29`）；中文保持原样（与现有 1917 处链接兼容，解析时统一 `decodeURIComponent`）。已有合法链接不改写。
- 验收：单测覆盖 `{folder}` 根目录/嵌套目录、`{vault}`、`{hash}`/`{hash8}`、非法字符净化、回退。

### FR-06 删除策略（回收站 / 永久 / 关闭）

- 保留 `deleteLocalAfterUpload` 作为总开关（false 时不删除任何本地文件）。
- 新增 `deleteMode`：
  - `trash`（默认）：`fileManager.trashFile(file)` → Obsidian 回收站或系统回收站。
  - `permanent`：直接删除本地文件（`vault.adapter.remove(path)` 或等价 Obsidian API）；设置界面选择时必须有明确警告确认，执行前提示不可恢复。
- 严格保护：`.md` 永远不删；只删「本次成功上传 + FR-01 校验通过（或校验关闭时上传返回 200）+ 已在笔记中替换为 COS 链接」的本地文件；去重命中复用的文件同样算「已确认存在于 COS」（但需校验通过）后才可删。
- 单篇笔记内部分失败时，只删成功项对应的文件。
- 验收：trash/permanent/关闭三模式测试；上传失败/校验失败不删；md 不删。

### FR-07 排除规则（文件夹 + 标签）

- 设置 `excludedFolders`：每行一个规则，匹配笔记相对于库根目录的路径（以 `/` 分隔）；支持精确目录前缀（`Archive` 匹配 `Archive/...`，不匹配 `Archives/...`）及 `*` 通配（如 `Templates/*`、`**/draft` 可按简单 glob 实现并在 DESIGN 说明）。匹配到即排除。
- 设置 `excludedTags`：逗号或换行分隔，允许带/不带 `#`；匹配笔记的 frontmatter `tags` 与正文行内 `#tag`（通过 `metadataCache.getFileCache(file)` 获取，必要时 fallback 读取文本）；嵌套标签按前缀匹配（排除 `project` 时 `#project/foo` 也排除）。大小写不敏感。
- 排除生效范围：
  - 自动上传（粘贴/拖拽触发的 `runAutoUpload`、`vault create` 自动上传）；
  - 批量同步（FR-03）跳过整篇，dry-run 报告中给出被排除笔记数；
  - 手动单篇命令（右键笔记上传 / FR-11 当前笔记图片 / 选中链接上传）默认也遵守排除规则并 Notice 提示「该笔记被排除规则跳过」。
- 排除规则不影响「批量下载 COS 附件到本地」（不适用）。
- 验收：文件夹前缀边界、通配、标签 frontmatter/行内/嵌套/大小写测试；批量跳过且不修改文件。

### FR-08 多桶 / 备份桶

- 启用 `enableBackupBucket` 后，每次实际上传（粘贴/拖拽/自动/批量/当前笔记）在主桶成功后，把同一份字节再上传到备份桶（Bucket/Region/Prefix，可配置；`backupSecretId/backupSecretKey` 为空时复用主桶密钥）。
- 备份 key：沿用相同相对路径/命名模板（在主桶生成的相对路径），拼接 `backupPrefix`；即备份桶对象 key = `[backupPrefix]/<相对 key>`（不含主桶 prefix）。备份桶 URL 不由笔记引用（笔记仍用主桶链接），仅做冗余；如备份域名可访问可选择记录在日志/报告。
- 备份上传同样执行 FR-01 校验与（独立的）FR-02 去重。
- 备份失败处理：默认不阻断主流程（笔记仍改为主桶链接、本地文件按策略删除），但在结果/批量失败清单中标记「备份失败」；可选择设置 `backupFailurePolicy`（`warn` 默认 / `abort`：abort 时视为该文件整体失败，不改笔记不删本地）。字段加入第 3 节表格。
- 下载仍只从主桶下载。
- 验收：mock 双上传成功；备份失败在 warn/abort 两种策略下的行为；备份去重命中不重复传。

### FR-09 图片处理（上传前压缩 / WebP / 尺寸限制 / 文字水印）

- 仅对位图图片（png/jpg/jpeg/webp/bmp/avif；GIF、SVG 不处理，直接原样上传）生效；应用于粘贴/拖拽上传、批量/当前笔记的本地图片上传。
- 处理顺序：解码 → 按 `maxImageWidth`/`maxImageHeight`（0 为不限）等比缩小 → 若 `convertToWebp` 则编码 WebP（否则保留原格式，若原格式为 bmp/avif 等浏览器 canvas 不支持输出时回退原图）→ `compressImages` 时按 `imageQuality` 压低质量（对 jpeg/webp）→ 若 `watermarkEnabled` 且 `watermarkText` 非空，绘制文字水印（颜色白色/黑色带对比阴影或半透明底随意，位置按 `watermarkPosition`，透明度 `watermarkOpacity`，字号按图片短边比例自适应，边距约短边 2%）。
- 处理后的字节才参与哈希去重、命名、上传、校验、删除判断；文件扩展名与 Content-Type 跟随实际输出格式；displayName 随 key。
- 若任一处理步骤失败（无法解码/编码/画布异常）：回退原图继续原流程并给出一条 warn 日志/Notice（不阻断上传）。
- 处理不得在移动端崩溃：使用 `createImageBitmap`/`HTMLCanvasElement`/`toBlob` 或 OffscreenCanvas 均可；需在单测中用 mock canvas 或在无 DOM 环境可跳过真实处理测试（测配置判定与回退逻辑）。
- 设置界面新增「图片处理」分组及相应控件。
- 验收：单测覆盖开关组合下的处理判定、格式选择、回退、GIF/SVG 跳过；真实 canvas 行为留待 Hermes 在 Electron/浏览器环境抽查。

### FR-10 安全增强（customDomain 校验 + 密钥加密存储）

**10.1 customDomain 校验**
- 允许为空（则用默认桶域名）。
- 非空时必须是合法 http/https URL 且只有 origin（不得含 path（除空）/query/hash/userinfo）。
- 允许的 hostname：
  - 当前桶的默认域名 `<bucket>.cos.<region>.myqcloud.com`；或
  - 若 `allowCustomCdnDomain=true`（设置里新增开关，需明确说明风险），才允许其它自定义 CDN 域名。
- 明确拒绝服务端点型错误值（如 `https://cos.ap-beijing.myqcloud.com`、`https://cos.ap-beijing.myqcloud.com/<bucket>`），保存时阻止并提示正确格式示例。
- 生成任何链接前再次自检：不合法时降级使用默认桶域名并给出警告（不得生成 404 链接）。
- 设置页提供「测试链接」预览（用当前配置生成一条示例链接，不发起上传）。
- 验收：单测覆盖合法桶域名、空、错误服务端点、带路径、CDN 未授权/授权。

**10.2 密钥加密存储**
- `encryptSecretKey=true` 时，`data.json` 不得出现明文 `secretKey`（置空），改为保存 `secretKeyEncrypted = { ciphertext(base64), iv(base64), salt(base64), iterations }`。
- 加密：WebCrypto PBKDF2（SHA-256，≥210000 次，随机 16 字节 salt）+ AES-GCM（随机 12 字节 iv）；明文为 SecretKey。主密码仅保存在内存（会话级），不落盘。
- 加载/首次需要上传时若已加密且会话未解锁：弹窗输入主密码；错误提示且不发送请求；可在设置中「设置/修改/清除主密码」（修改需验证旧密码，清除需验证当前密码并写回明文——若用户选择清除）。
- 设置界面 SecretKey 输入框改为密码类型；日志/错误信息不得打印明文密钥。
- 未开启加密时保持原行为（明文），但在设置页标注风险提示。
- 验收：单测用 Node/WebCrypto（或在 vitest 环境 polyfill `crypto.subtle`）验证加密→解密往返、错误密码失败、data.json 无明文、迁移逻辑。

### FR-11 单独上传当前文档图片（参考 local-images-plus 的功能区分）

背景：`obsidian-local-images-plus` 的命令区分「当前笔记（插件目录/ Obsidian 附件目录）」与「全部笔记」。本插件应提供同样的粒度区分，且明确「仅图片」与「全部附件」的差别：

- 新增命令「上传当前笔记图片到 COS」（id `upload-current-note-images-to-cos`）：
  - 只处理**当前活动笔记**（`workspace.getActiveFile()`，非 md 或无活动笔记给 Notice 并退出）。
  - 只处理该笔记中引用**本地图片**的链接（图片扩展名集合沿用插件现有图片判定：png/jpg/jpeg/gif/webp/bmp/svg/avif 等）；不处理 PDF/音视频等非图片附件；不处理已有外部 URL。
  - 支持 wiki 嵌入 `![[...]]`（含子目录路径）、Markdown 图片 `![...](本地路径)`；范围、替换格式、校验、去重、命名、图片处理、删除策略与批量一致。
  - 不改动笔记中其他非图片附件引用。
- 保留既有区分：
  - 文件树右键笔记「上传笔记内本地附件到 COS」= 该笔记内全部本地附件（图片+允许的附件）。
  - 命令面板「批量同步库内附件到 COS」= 全库（按 FR-03 增强）。
  - 「上传当前笔记图片到 COS」仅当前笔记且仅图片，可放在编辑器右键菜单/命令面板。
- 验收：模拟笔记同时含本地图片、PDF 附件、外部图片，执行命令后只有本地图片被替换/上传；无活动笔记、非 md 笔记、排除笔记路径的测试。

## 5. 非功能与质量要求

- 测试：每个 FR 有对应 vitest 用例；保留并让现有全部测试通过；新增逻辑模块尽量纯函数化便于测试。
- 构建：`pnpm test` 与 `pnpm build` 通过（若需安装依赖，由 Hermes 执行；Codex 可先写好代码，Hermes 跑测试并把失败反馈给你修正）。
- 兼容性：旧 `data.json` 无新字段时 `loadData` 合并默认值；旧笔记中已存在的正确 COS 链接不被改写；旧的自定义命名模板行为保持（除新增变量与路径净化）。
- 性能：批量默认并发 3；去重索引避免每次上传全量列举（有缓存/一次性构建）；大库（600 篇/2000 引用）批量过程 UI 可取消且不卡死（单篇处理间让出事件循环/使用 async 调度）。
- 安全：不记录 SecretKey 明文；不将密钥/签名 URL 发送到非 COS/非配置域名；只对配置的桶域名链接做下载/体检/去重。
- 可观测性：关键失败 `console.error` 保留；用户可见失败有明确中文原因。
- 发布产物：`main.js`、`manifest.json`（如需样式再加 `styles.css`）复制到 `.obsidian/plugins/tencent-cos-uploader-custom/`；`manifest.json` id=`tencent-cos-uploader-custom`，name=`Tencent Cloud COS Uploader (Custom)`，version=`1.2.0`，minAppVersion 保持 `1.6.6`，isDesktopOnly=false。

## 6. 交付物与协作流程

1. **Codex（策略）**：`docs/DESIGN.md`，包含：模块划分/文件改动清单、设置/数据模型与迁移、每个 FR 的实现方案（含去重索引、校验、并发/取消、加密、图片处理、当前笔记命令的解析复用）、关键边界与风险、测试清单与实现顺序。先只写 DESIGN，不改源码。
2. **Codex（编码）**：按 DESIGN 实现全部 FR（含类型、设置 UI、命令、测试、README 更新、`docs/IMPLEMENTATION.md` 中 FR→文件/测试 对照表）。可按 FR 分阶段提交，但最终工作区需完整可构建。
3. **Hermes（执行）**：负责克隆/分支/依赖安装、运行 `pnpm test` / `pnpm build`、把失败日志回给 Codex 修复、部署插件到库（独立 id，复制 data.json）、冒烟验证、最终库内链接复核。
4. **Codex（复核）**：对最终 diff 与测试结果做代码审查，输出问题清单（阻塞/非阻塞）；阻塞项由 Codex 修正，Hermes 复测，直至通过。

## 7. 验收清单（Definition of Done）

- [ ] FR-01 ~ FR-11 全部实现，含各 FR 验收点所列测试。
- [ ] 原有测试全部通过；`pnpm build` 产出 `main.js`。
- [ ] 旧 `data.json` 可无缝加载；旧笔记链接不被破坏。
- [ ] 弹窗文案与实际删除行为一致；子目录 wiki 嵌入可被批量识别；错误 customDomain 被拒绝。
- [ ] 新命令「上传当前笔记图片到 COS」可用且只处理当前笔记的本地图片。
- [ ] `docs/DESIGN.md`、`docs/IMPLEMENTATION.md` 已产出；README 增补新功能说明。
- [ ] Codex 最终复核无阻塞问题。
