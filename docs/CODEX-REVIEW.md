# Codex 最终代码审核

## 结论

**有问题：5 项阻塞问题（P1 两项，P2 三项），当前不能判定验收通过。**

审核日期：2026-12-16。审核对象：当前分支 `41bf72e` 相对上游基线 `9f5cfab` 的改动，包括源码、测试、设置、依赖、发布元数据、构建产物及三份需求/设计/实施文档。FR-01～FR-11 均有实现和对应自动化测试，但共享附件保护、刷新时的写入保护、下载链接编码、图片资源预算以及加密后的备份账号配置仍有缺口。

本次只写本文件；没有修改源码、测试、其他文档、配置或构建产物，没有安装依赖、部署插件、访问真实 Obsidian 库或请求实际 COS。补充验证使用内存中的构建结果和模拟接口，不新增测试文件。

## 阻塞问题清单

### B1 · P1：引用扫描遗漏合法图片引用，可能删除仍在使用的共享附件，并误报孤儿对象

- **位置**：`src/attachment-links.ts:49`、`src/attachment-links.ts:85`；删除调用点 `src/attachment-cleanup.ts:21`、`src/attachment-cleanup.ts:45`；孤儿判断 `src/link-checker.ts:54`、`src/link-checker.ts:129`。
- **原因**：解析器解析外层 Markdown 链接后直接跳到其末尾，不遍历链接文字中的图片；同时不识别引用式图片。删除保护把解析结果为空视为没有引用，未覆盖的语法不会触发“无法证明安全则保留”。
- **复现**：A 笔记完成 `assets/pic.png` 上传并改链；B 笔记仍有 `[![pic](assets/pic.png)](https://example.com)`，或 `![pic][shared]` 加定义 `[shared]: assets/pic.png`。内存探针中，前者只解析出外层 `https://example.com`，后者解析结果为空；两种情况下 `AttachmentCleanup.flush()` 都调用了 `trashFile('assets/pic.png')`，且没有清理警告。永久模式使用相同引用判定，随后走 `vault.delete(current, true)`，也缺少这层保护。
- **关联影响**：将上述内层图片换成当前桶 URL 后，实际运行 `LinkChecker.scan()` 和 `findOrphans()`：`referenceCount=0`、`scanComplete=true`，被引用的 `assets/pic.png` 却进入 `orphans.state='complete'` 清单。体检本身不会删除对象，但会给用户错误的清理依据。FR-06 的共享引用保护及 FR-04 的完整孤儿判断因此不成立；FR-11 也会漏传嵌套图片。
- **建议**：把“可替换引用”与“必须保护的引用”分别完整处理。支持嵌套图片和引用式定义，删除前结合 Obsidian 元数据与当前文本核对；遇到无法完整解析的可能引用时保留文件。孤儿检测同样不能在遗漏引用时发布确定清单。补充跨笔记、被排除笔记、trash/permanent、下载暂存回滚和孤儿检测的回归用例。

### B2 · P1：刷新图片有效期绕过笔记事务，异步期间的用户修改会被覆盖

- **位置**：`src/main.ts:505`、`src/main.ts:524`、`src/main.ts:535`。
- **原因**：该入口读取磁盘旧内容，等待异步签名，然后直接 `vault.modify(note, updated)`；没有进入共享 `NoteTransaction.withLock()`，也没有检查当前编辑器/磁盘内容是否仍与快照一致。`assertOperationActive()` 只检查凭据代数和卸载状态，不能检查笔记变化。该入口还保留独立正则及 `String.replace()`，没有复用保护代码区的按位置解析。
- **复现**：启动 `refreshNoteImageExpiry()`，让 `signObjectUrl()` 等待；在等待期间给笔记追加“用户刚写的新内容”，再返回新签名 URL。实际调用当前方法后，最终磁盘内容只有旧正文与新 URL，追加文本消失（探针 `userEditSurvived=false`）。它也能与本分支新增的批量/当前图片写入交错，覆盖这些入口刚提交的结果。
- **需求/设计差距**：上游已有直接写回做法；本分支修正了刷新域名及完整 key，但 `DESIGN.md` 的统一解析、跨入口互斥和冲突保护承诺仍未覆盖此入口。这是最终数据保护缺口，不将其误称为本次才引入的旧逻辑。
- **建议**：刷新同样使用共享笔记锁、权威文本快照、位置替换、一次提交及落盘确认；文本发生变化时保留当前内容并报告冲突。增加异步签名期间编辑、与批量操作交错、代码/注释内同 URL、打开编辑器未保存内容等测试。

### B3 · P2：下载非图片附件时未编码本地目标，成功报告可能对应断开的附件链接

- **位置**：`src/attachment-links.ts:121`；新下载流程调用点 `src/note-sync-service.ts:103`。
- **原因**：`metadataCache.fileToLinktext()` 给出的链接文本直接拼入 Markdown destination，没有百分号编码或正确包裹/转义。Obsidian 附件目录可以含空格，文件名也可能含不平衡括号；这些字符并未被 `sanitizeFileName()` 完全消除。
- **复现**：目标为 `My attachments/report.pdf` 时生成 `[pdf](My attachments/report.pdf)`；目标为 `report)final.pdf` 时生成 `[pdf](report)final.pdf)`。内存探针中两者均无法被本项目解析器重新识别，后一个还会提前关闭 Markdown destination。下载流程仍将替换提交并计入成功，原 COS 链接被移除。
- **需求/设计差距**：builder 的这部分语义来自上游，当前重写的批量下载流程继续复用，最终未满足附件下载后可正常引用的要求；现有下载测试使用的简单文件名/目录没有暴露此问题。
- **建议**：通过 Obsidian 的链接生成能力，或对原始本地目标进行一次正确编码，保证目录空格、括号、百分号及锚点字符可往返。补充实际下载→提交→重新解析/解析到同一 `TFile` 的测试，覆盖图片与非图片、同名路径和带空格附件目录。

### B4 · P2：图片处理没有设计要求的全局解码限制和画布预算，移动端发布条件未满足

- **位置**：`src/image-pipeline.ts:45`、`src/image-pipeline.ts:47`、`src/image-pipeline.ts:49`；并发入口 `src/batch-runner.ts:75`；验收记录 `docs/IMPLEMENTATION.md:49`。
- **原因**：每个上传任务独立解码并申请完整输出画布，只有用户配置的宽高限制，没有全局图片信号量、内部像素/字节预算或按体量降低并发。默认宽高 `0/0` 表示不限；仅启用压缩或水印就可能申请原尺寸画布。网络信号量不约束解码和画布分配；`try/catch` 无法兜住进程级 OOM。
- **复现证据**：不分配真实大图的 backend 探针给出 `12000×10000` 尺寸，当前代码向 `canvas()` 请求同等尺寸，即 1.2 亿像素、仅 RGBA 约 480 MB，尚未包括解码源、原字节和编码输出。另一个延迟 decode 的三任务探针测得同时解码峰值为 **3**，没有设计中的全局限 **1**。
- **需求/设计差距**：`DESIGN.md:373` 要求内部画布预算和超预算回退，`DESIGN.md:494` 要求图片解码全局限 1；该设计还明确将移动端真机验收作为发布条件。Hermes 记录只完成 Mac Electron，iOS/Android 和真实大库规模尚未验证，不能据 400×200 的成功样本宣布移动端路径已经验收。
- **建议**：落实共享解码/处理限流、集中定义的像素和估算内存预算，能提前检查时在解码前检查，超预算整体回退原图并提示；限制同时持有的大图资源。增加超预算及多篇并发处理测试，并完成设计要求的移动端验证后再通过该发布门槛。

### B5 · P2：开启加密后无法通过设置新增独立备份账号

- **位置**：`src/settings.ts:204`、`src/settings.ts:249`、`src/settings.ts:327`；保存约束 `src/settings-store.ts:41`、`src/settings-store.ts:48`；密文更新 `src/credential-vault.ts:64`、`src/credential-vault.ts:94`。
- **原因**：备份 SecretId 单独即时保存，密钥通过另一个“保存密文”按钮更新，缺少账号对的原子配置入口。从“复用主账号”的加密状态新增独立账号时，先保存 ID 会被判定为缺少备份密文而拒绝；先保存密钥又会因当前 ID 为空而被成对校验拒绝。
- **复现**：使用真实 `SettingsStore`/`CredentialVault` 在内存中先配置主密钥、开启主密码，再尝试保存新的 `backupSecretId`，得到“加密设置不完整或包含明文，已阻止保存”；随后调用 `updateSecret('backup', ..., password)`，得到“备份账号 SecretId 和 SecretKey 必须同时填写”。最终备份 ID 和备份密文均不存在。UI 正好将这两项拆成上述两个操作，无法完成配置。
- **需求/设计差距**：FR-08 独立备份账号与 FR-10 加密必须能组合使用。现有测试覆盖“先有独立账号再开启加密”和非法半对凭据，但未覆盖从加密复用模式新增独立账号。
- **建议**：提供同时提交备份 SecretId 和新 SecretKey 的凭据事务，在验证主密码、加密及持久化全部成功后统一切换状态；不要要求用户清除加密、落盘明文才能新增账号。补充设置 UI 到存储事务的组合测试及保存失败回滚测试。

## 非阻塞建议清单

1. **Hermes 记录应区分实测与自动化证明**（`docs/IMPLEMENTATION.md:10`、`:43`、`:45`、`:49`）。FR-02 实测栏描述的是同篇两张同内容图片，没有记录插件重载后的第二次上传；跨会话行为目前由自动化用例证明。原 URL 私有签名、真实分页/403、最低 Obsidian 1.6.6、iOS/Android 和真机规模测试也不能从“完成”标题中推定已实测。建议逐项补执行日期、命令、脱敏输出/截图位置及实际覆盖范围。当前仓库没有这些实测的原始证据，本审核只能核对叙述与代码是否相容，不能独立认证真实 COS 结果。
2. **更新记录的文档状态及格式**（`README.md:3`、`docs/IMPLEMENTATION.md:41`、`:55`、`:68`）。README 仍称实测“待 Hermes 填写”，交接表仍叫“占位”，文件清单称不含 `main.js`/lockfile，但后续交接已经构建/更新；应区分历史实现批次与最终交付。基线到 HEAD 的 `git diff --check 9f5cfab..HEAD` 实际报出实施记录 **13 处行尾空白**；本次没有修改它们。历史“diff --check 通过”不能作为当前完整 diff 的结论。
3. **未校验文件的保留策略应同步回需求**（`docs/REQUIREMENTS.md:130`、`src/attachment-cleanup.ts:40`、`docs/IMPLEMENTATION.md:83`）。原始 FR-06 允许关闭校验时以 PUT 200 作为删除条件；最终实现与实施记录采用更保守策略：`verification='skipped'` 可以改链，但不能删除。本审核按用户此次强调的未校验文件保护确认该行为安全，建议同步需求，避免后续维护者把它当成 bug 放宽。
4. **收紧删除资格类型**（`src/attachment-cleanup.ts:8`、`:40`）。生产调用目前传入完整上传结果，但 `CleanupCandidate.result` 可省略，省略时不会检查远端校验状态；建议用不同类型区分上传源清理与下载暂存回滚，让上传清理候选必须携带已校验证明，防止后续入口误用。
5. **凭据变更后的上传器恢复保持一致**（`src/main.ts:124`、`:209`、`src/settings.ts:249`）。修改备份凭据会清空 uploader，备份输入又没有触发重建；明文模式下右键/选区/刷新用的 `tryEnsureUploader()` 会直接提示未初始化，而批量/当前图片命令可以按需恢复。建议这些入口统一走恢复流程，并覆盖改备份凭据后的首次操作。
6. **最小版本与类型依赖保持可复现**（`pnpm-lock.yaml:43`、`manifest.json:5`）。锁文件同时更新了 Obsidian 类型及其 CodeMirror/Moment 依赖，不只新增 MD5 包；本次无运行时 Node external，但用 latest 类型通过编译不能证明最低 1.6.6 的实际兼容性。建议补最低版本冒烟记录；本次 37 个 lint warning 没有类型/构建阻塞。

## 已核对项

> 🧠 **From Hindsight memory (COS uploader 阶段 4–5 去重、图片处理与备份)** — 历史记录将本 fork 的目标列为 FR-01～FR-11 加“仅上传当前笔记图片”，并约定 Hermes 负责真实库实测、Codex 负责最终审核。该记录反映过去进度；本报告的实现、测试与问题结论均重新核对当前代码和仓库文档，不沿用历史完成声明。

### FR 实现与测试对照

| FR | 已核对实现与测试 | 审核判断 |
| --- | --- | --- |
| FR-01 先校验后改链/删除 | `cos-client.ts`、`object-verifier.ts`、`uploader.ts`、`note-sync-service.ts`；`object-verifier.test.ts`、`cos-client.test.ts`、`uploader.test.ts`、`plugin-integrity.test.ts` | 实现与测试均存在。新 PUT 仅接受 200；HEAD 长度+强 MD5 ETag，缺可靠头/405/501 最多完整 GET 一次，明确长度/MD5/权限/网络错误失败。下载在验证后才 createBinary。未发现默认校验失败仍提交或删源的路径；链接提交本身另有 B2/B3。 |
| FR-02 跨会话 MD5 去重 | `hash.ts`、`dedupe-index.ts`、`uploader.ts`；`hash.test.ts`、`dedupe-index.test.ts`、`uploader-pipeline.test.ts` | 实现与测试均存在。持久索引、新实例复用、分页发现、24h TTL、权限降级、同 hash 单航班、失效候选回退、主备作用域、实际 PUT 才递增 counter 均有覆盖；每次复用强制在线验证。Hermes 同篇去重与实现相容，重载实测证据不足。 |
| FR-03 批量预演/并发/取消/按篇提交 | `batch-runner.ts`、`operation-control.ts`、`note-transaction.ts`、`note-sync-service.ts`、`main.ts`、`modal.ts`；`batch-runner.test.ts`、`note-committer.test.ts`、`plugin-stage67.test.ts`、`modal.test.ts` | 实现与测试均存在。只读预演、1/3/8 实际请求并发、篇内顺序、部分成功一次提交、在途取消收尾、不再调度新篇/引用/删除、失败复制、模拟 600 篇/2000 引用均有覆盖。正常同步事务有冲突检查；刷新例外见 B2，非图片下载目标见 B3。 |
| FR-04 链接体检/孤儿 | `link-checker.ts`、`main.ts`、`modal.ts`；`link-checker.test.ts`、`plugin-link-checker.test.ts` | 实现与测试均存在。原 URL HEAD→同 URL Range GET、不重签、不向原 URL加 Authorization、200/206 分开、并发/取消、完整分页、403、快照变化和只读路径均有覆盖。引用解析完整性有 B1，不能无条件确认孤儿清单可靠。 |
| FR-05 命名/路径安全 | `naming.ts`、`domain-policy.ts`、`uploader.ts`；`naming.test.ts`、`domain-policy.test.ts`、`uploader.test.ts` | 实现与测试均存在。folder/vault/hash/hash8、旧变量、路径净化、空结果回退、1024 字节上限、远程 key 编码、禁止覆盖及 409 后缀重试已核对。远程链接编码与本地下载链接不是同一路径，后者见 B3。 |
| FR-06 删除策略 | `attachment-cleanup.ts`、`settings.ts`、`main.ts`；`attachment-cleanup.test.ts`、`plugin-stage67.test.ts`、`settings.test.ts` | 实现与测试均存在。关闭/trash/permanent、设置与执行确认、md/MD 排除、源 MD5 复查、未校验保留、提交失败保留、普通共享引用/未保存视图保护均有覆盖；不能全面通过，见 B1。 |
| FR-07 排除规则 | `exclusion-rules.ts`、`note-sync-service.ts`、`main.ts`；`exclusion-rules.test.ts`、`plugin-stage67.test.ts`、`plugin-current-images.test.ts` | 实现与测试均存在。目录边界、路径段 */**、frontmatter/正文/嵌套标签/大小写、同步粘贴拦截前跳过、执行时复查及下载不应用上传排除已核对。 |
| FR-08 主备桶 | `uploader.ts`、`credential-vault.ts`；`uploader-pipeline.test.ts`、`plugin-integrity.test.ts` | 实现与测试均存在。主备同一最终字节、独立 scope、主命中补备份、backupPrefix+主 relativeKey、warn 可提交/报告、abort 原文源文件保留及重跑复用、禁止覆盖已核对。加密后新增独立备份账号存在 B5。 |
| FR-09 图片处理 | `image-pipeline.ts`、`uploader.ts`；`image-pipeline.test.ts`、`uploader-pipeline.test.ts`、`plugin-current-images.test.ts` | 实现与测试均存在。解码→等比缩小→最终尺寸水印→一次编码，输出格式/质量/MIME/扩展名一致；GIF/SVG/TIFF 跳过、异常整体原图回退、处理后字节用于 MD5/主备/命名均已核对。Hermes 小图 WebP/水印记录与此顺序一致；预算/并发缺 B4。 |
| FR-10 域名/密钥加密 | `domain-policy.ts`、`secret-crypto.ts`、`credential-vault.ts`、`settings-store.ts`、`settings.ts`；`domain-policy.test.ts`、`credential-vault.test.ts`、`settings-store.test.ts`、`settings.test.ts` | 实现与测试均存在。服务端点/路径/query/hash/userinfo 拒绝、CDN 显式授权、运行时回落、密码输入、PBKDF2/AES-GCM、主备密文、错误密码及保存失败保护已核对；与备份配置组合存在 B5。 |
| FR-11 当前笔记图片 | `main.ts:339`→共享 `NoteSyncService`；`plugin-current-images.test.ts`、`plugin-lifecycle.test.ts` | 实现与测试均存在。异步前固定活动 Markdown 身份；真实扩展名分类，PDF/媒体/外部 URL/已有 COS/其他笔记保留；无活动、非 md、排除、切换活动文件有覆盖；共享解析遗漏仍受 B1 影响。 |

### 安全与数据保护

- `.md`/`.MD` 在本地附件分类、上传筛选、上传源删除、下载暂存回滚中均有独立保护；未发现正常路径会删除 Markdown 笔记。已上传但未改链落盘、校验失败、源字节改变的文件会保留。**共享附件不能整体确认安全，B1 已复现漏保护。**
- 新上传对象、在线去重验证、下载和列举均通过 `CosClient` 发往规范 HTTPS 桶域名；Authorization 只进该请求。现有 COS 下载/刷新/体检根据当前桶或已授权 CDN 识别，普通外链转存只做无 COS 凭据 GET。未发现服务端点型 customDomain 能绕过校验生成缺 bucket 链接。用户明确授权的 CDN 是否正确回源仍须真实验证，语法校验不能保证可达性。
- 加密使用 PBKDF2/SHA-256 **210000 次**、随机 **16 字节 salt**、AES-GCM-256、随机 **12 字节 IV**，主/备角色绑定 AAD。加密设置保存要求两个明文字段为空；解锁结果留在凭据服务，不回填设置。错误密码不提供凭据，密文损坏阻止覆盖。未发现加密模式将 SecretKey 或主密码写入索引/data.json 的生产路径；未开启加密时明文保存是显式保留的模式，UI 已说明。
- 生产 COS 传输错误以固定阶段/HTTP 状态重建，不输出请求、响应正文或凭据；批量/体检复制报告去 URL query 和敏感字段；去重索引只保存目标身份、key、长度、摘要和扫描进度。未发现主动记录 SecretKey、Authorization 或完整私有签名 URL 的新增路径。本次没有读取或展示真实凭据。
- 上传前准备、远端成功、笔记落盘、源删除的状态分开；备份 warn 与主失败分开。没有自动删除 COS 对象的接口。原始 `requestUrl` 的缓冲/物理取消限制在设计与实现记录中已有明确说明，不将这些平台限制当成测试已解决。

### 子目录缺陷、文案与 Hermes 记录

- `tests/plugin-stage67.test.ts:18` 完整覆盖 `_resources/子目录/图(1),版本（2）_MD5.jpg` 的 wiki 解析→正确文件→改链→清理，含宽度及代码示例保留；`plugin-current-images.test.ts:26` 同时覆盖中文全角括号、子目录及 Markdown 路径。含目录且找不到的引用不会回退到别处同名附件。已确认原工单中的主要子目录回归路径被修复，B1 是额外语法边界。
- `describePolicy()` 从同一设置快照产生关闭/回收站/永久/关闭校验/备份策略文案，批量不再固定声称“不会删除本地文件”；永久模式明确不可恢复，并有测试。未校验源保留的文案与最终代码一致。
- Hermes 记录的 **29 文件/631 测试**、**300320 字节 main.js** 与本次本地验证一致；真实双桶 warn/abort、100×50 WebP、最终编码前水印、小样本共享引用保留、错误域名降级及主密码交互在实现上均有对应路径。记录没有覆盖本报告补充的边界，因此这些实测成功与 B1～B5 并不矛盾。
- 本次没有访问真实测试库或云桶，也没有原始截图/请求日志用于独立复验 13 篇/16 引用、对象字节、像素差异等数值；这些数值按 Hermes 的仓库记录引用，不冒充本次观测。移动端及真实 600 篇规模明确仍未测，不能列为已通过。

### 本次实际执行的验证

| 验证 | 结果 |
| --- | --- |
| `pnpm exec vitest run --no-cache` | **29 个文件、631 个测试通过**。 |
| `pnpm exec tsc --noEmit --skipLibCheck --incremental false` | **通过**。 |
| `pnpm exec eslint src tests` | **0 error、37 warning**；没有使用 `--fix`。 |
| 现有生产 esbuild 参数，`write:false` 内存构建 | **通过**，与已提交 `main.js` **逐字节一致**，均为 **300320 字节**；SHA-256 均为 `6cee149126f42dfaf147d5342a1f2a419c18e7c948428f3c73fbe86eb49cd50f`；运行时 external 仅 `obsidian`。没有执行会覆盖产物的 `pnpm build`。 |
| `git diff --check 9f5cfab..HEAD` | **未通过**：`IMPLEMENTATION.md` 13 处行尾空白，属非阻塞格式问题。 |
| 不落盘的补充探针 | 复现 B1 共享附件删除和确定性误报孤儿、B2 覆盖异步期间编辑、B3 本地目标编码失败、B4 无画布预算及三任务同时解码、B5 加密后备份账号新增失败。均使用当前源码在内存构建后的真实函数，外围接口为模拟。 |

现有测试覆盖了每个 FR 的主要成功与失败路径，但没有覆盖上述五组边界；测试全绿不足以确认本次最终验收通过。修复后应补相应回归测试，并复核受影响的真实平台行为。
