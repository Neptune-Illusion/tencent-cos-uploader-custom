# 1.2.3 热修复（2026-12-16）

- 提示“跨会话缓存未保存，当前会话仍可去重”的根因：Obsidian `adapter.rename` 在目标文件已存在时抛 `Destination file already exists!`，去重索引 `cos-index.v1.json` 第二次 flush 起就失败，只留下 `.tmp`。
- 修复：`DedupeIndex.flush()` 在 rename 失败且目标存在时，如适配器支持 `remove`，先删除旧索引再 rename 替换；写失败仍告警并保留旧索引。
- 回归：新增目标已存在覆盖场景测试；`pnpm test` 731 项通过；Mac 真实测试库上传后无告警，索引文件正常更新且无 `.tmp` 残留。

# 1.2.2 规则调整（2026-12-16，按用户要求）

- 用户明确要求：不要把 HTML 语法（如 `<img src="...">`、`<font>`）识别为图片引用，只识别真正的图片内链（wiki 嵌入 `![[...]]` 与 Markdown 图片语法）并上传。
- 实现：`scanAttachmentReferences` 在保护扫描前屏蔽 HTML 标签，不再因 HTML 标签判为“语法无法完整解析”，也不会把 `<img>` 计入引用/孤儿保护；真实 wiki/Markdown 图片引用仍完整处理。
- 回归：移除旧 HTML 保护断言，新增“HTML img 不导致扫描不完整/不阻断清理”测试；`pnpm test` 730 项通过。

# 1.2.1 热修复（2026-12-16）

- 403 根因：对象 key 含 `+`（笔记标题 `..._moe+知识图谱`）时，`encodeKeyForMarkdown` 未把 `+` 编码进 URL 路径，而 COS 签名按 `%2B` 计算，`PUT` 返回 403。修复：将 `+ & = ; , $ @` 等保留字符加入路径编码集合，统一与签名规范化一致。
- `CLEANUP_RETAINED` 根因：库内大量笔记含 `<font>` 等 HTML 标签，保护扫描标记不完整；原逻辑对全库任一笔记不完整即阻断所有附件删除。修复：`AttachmentCleanup.hasReferences` 在扫描不完整时仅当该笔记文本包含目标文件名/主干名（含 URL 编码形式）才保守保留；下载暂存回滚仍采用严格模式。
- 回归：新增命名编码与清理测试，`pnpm test` 732 项全部通过；Mac 真实测试库验证：标题含 `+` 的笔记上传成功（key 中编码为 `%2B`）且本地图正常删除，含 HTML 无关笔记不再阻断清理；生成新版本 1.2.1。

# Hermes 复核修复后的补充实测（2026-12-16，Mac 真实测试库）

- 代码修复后 `pnpm test`：**31 个文件、731 个测试全部通过**；`pnpm build` 成功，main.js 重新部署到 `/Users/matcha/obsidian-cos-test-vault` 的 `tencent-cos-uploader-custom` 插件目录并重启加载。
- B1 转义/实体保护实测：笔记 B 含 `[![e](b1/esc&#46;png)](https://example.com)` 与 `[![e2](b1/esc\.png)](https://example.com)`；对另一篇引用同一 `Inbox/b1/esc.png` 的笔记执行「上传当前笔记图片到 COS」后，图片改链成功，且 `Inbox/b1/esc.png` **仍保留未被删除**（共享附件保护生效）。
- B3 下载编码实测：将 vault 附件目录设为 `My attachments`（含空格），对含 COS 图片链接的 `Inbox/FRB3.md` 执行 `downloadCosAttachmentsInNote`，结果 `downloadedCount=1, failedCount=0`；文件创建于 `My attachments/FRB1A-2026-1216-093137-1.webp`，笔记生成 `![[My attachments/FRB1A-2026-1216-093137-1.webp]]`（未百分号编码），Obsidian `metadataCache.getFirstLinkpathDest` 解析回同一文件路径。
- 验收平台范围按用户指示：本次仅 macOS Obsidian 真实测试库；iOS/Android 真机未验证并已在 DESIGN/IMPLEMENTATION 记录。

---

# CODEX-REVIEW-2 剩余阻塞修复（2026-12-16，当前）

本次按用户明确范围修复 B1/B3，并落实 B4 平台范围调整。只修改必要源码、测试与文档；不更新 `main.js`、manifest 版本或依赖，不降级已实现的全局限流与图片预算。

- B1：Markdown destination 单层还原全部 ASCII 标点反斜杠转义、十进制/十六进制数值实体及常见命名实体；wiki 保留字面路径。无法可靠解释的实体、非法码点或不支持语法均使保护扫描不完整，删除/暂存回滚保留附件，孤儿检测不发布确定清单。补齐嵌套/尖括号/引用式目标、两种删除模式、下载提交冲突，以及未保存编辑器与滞后元数据组合回归。
- B3：图片 wiki 使用完整、原始未编码路径，保留宽度；非图片 Markdown 目标按 Obsidian 的 `decodeURI` 边界编码，空格/中文/括号/字面百分号正确往返，`&` 使用实体保护。共享解析器按链接语法区分是否解码。创建前净化文件名中的 `#` 及图片 wiki 分隔符；若附件目录仍无法安全表达，在创建前失败并保留原文。新增 PNG/PDF、中文、空格目录、字面 `%`/`%20`/`%25`、保留字符和同名路径的独立解析边界断言。
- B4：用户确认所有功能验证均在 Mac 实际测试库中完成。本次发布验收仅限 macOS Obsidian 真实测试库；iOS/Android 真机验收范围外、未验证，不作为发布门槛。manifest 保持 `isDesktopOnly=false`，既有跨实例全局限 1、源像素/画布/总量预算与回退代码全部保留。已记录的 Mac 实测环境为 Obsidian 1.15.1、独立测试库，结果见下方 Hermes 实测表。
- 文档：清理本文件原有 13 处行尾空白，README 更新已记录 Mac 实测与未验证范围，移除“待 Hermes 填写”。

本轮验证（使用已有依赖，未安装或更新依赖）：

- `node node_modules/vitest/vitest.mjs run --no-cache`：**31 个文件、731 项全部通过**，保留原有行为覆盖，新增 50 项回归。
- `node node_modules/typescript/bin/tsc --noEmit --skipLibCheck --incremental false`：通过。
- `node node_modules/eslint/bin/eslint.js src tests --format json`：**0 error、41 warning**，与原有警告数一致。
- 以生产打包选项执行 esbuild `write:false` 内存构建：通过，运行时 external 仅 `obsidian`；未覆盖 `main.js`。
- 只读提取本机 Obsidian 1.15.1 原始 `worker.js` 与 `getFirstLinkpathDest/getLinkpathDest`，以独立上下文、内存文件索引对照：**37 个场景通过**。覆盖 PNG/PDF、空格目录/中文、括号、字面百分号/实体样式文件名/保留字符、同名路径，以及反斜杠转义/十进制与十六进制/命名实体的嵌套、尖括号、引用式目标；不安全路径在创建前拒绝。核对 Markdown 元数据使用 `decodeURI`、wiki 不解百分号编码，测试的独立解析边界据此编写。
- `git diff --check` 通过；本文件原有 13 处行尾空白已移除。

既有 Mac 实测记录与本轮补丁验证分别记载。本轮未部署新产物或读写任何真实库，新增边界测试和实际程序离线验证不等于已在 Mac 库重新验收；iOS/Android、最低 Obsidian 版本、真实大库规模仍未验证。

---

# CODEX-REVIEW B1～B5 修复记录（2026-12-16，历史）

本轮逐项修复 `docs/CODEX-REVIEW.md` 的全部五个阻塞问题。以下为本次源码与模拟环境回归结果；后文 Hermes 实测表保留为历史交接，不能替代后续边界复测。当前平台范围见本文开头，移动端真机验收不属于本次发布门槛。

| 阻塞项 | 修复文件与行为 | 新增回归测试 |
| --- | --- | --- |
| B1 引用遗漏与误删/孤儿误报 | `src/attachment-links.ts` 区分可替换引用与保护扫描：嵌套链接只改内层，保护扫描保留内外目的地，并读取完整/折叠/简写引用式定义及标题、转义路径；引用式定义只保护，不直接改写。`src/attachment-cleanup.ts` 联合磁盘、未保存视图及 Obsidian `resolvedLinks`；未知语法、异常路径、歧义同名、扫描/删除间编辑变化均保留。`src/link-checker.ts` 使用保护扫描，无法证明完整及发布前编辑器变化时不输出确定孤儿清单。 | `tests/review-regressions.test.ts`：跨篇、排除笔记、未保存视图、trash/permanent、下载提交冲突后的暂存回滚、元数据引用、嵌套 HTML、未解析语法、异常百分号、转义定义与删除前新增引用。`tests/link-checker.test.ts`：嵌套/三种引用式 COS 图片不报孤儿，未知/破损/HTML 语法不发布确定清单，异步复查间未保存内容变化撤销清单。 |
| B2 刷新覆盖用户编辑 | `src/main.ts` 刷新复用共享 `NoteTransaction` 的锁与权威快照；`src/attachment-links.ts` 提供 destination 精确位置，保留标题、文字、代码/注释中的同 URL；一次提交后才提示完成。`src/note-transaction.ts` 同时保存磁盘基线，提交前检查视图和磁盘冲突，保存后确认落盘。 | `tests/review-regressions.test.ts`：异步签名期间磁盘/编辑器/打开视图时的磁盘编辑保留并报冲突；未保存正文、代码/注释、重复 URL、标题/文字同 URL、嵌套图片；共享锁串行及实际 `NoteSyncService` 上传交错；保存失败不宣告完成。 |
| B3 下载本地链接未编码 | `src/attachment-links.ts` 对原始本地目标按路径段编码一次，包括空格、括号、百分号、锚点和 wiki 分隔符；图片也使用安全目标。`src/note-sync-service.ts` 使用新建 `TFile.path` 完整路径，避免缩短路径后落到别处同名附件。 | `tests/review-regressions.test.ts`：PNG/PDF 实际下载→一次提交→重新提取→解析到同一 TFile，覆盖空格目录、中文、平衡/不平衡括号、字面 `%20`、`#`、方括号/竖线/问号、同名路径。保留原下载测试，将两处短链接断言更新为完整路径。 |
| B4 图片处理缺少全局预算 | `src/image-pipeline.ts` 模块级信号量覆盖准备、解码、画布、编码与释放，跨实例全局限 1。集中常量：源像素最多 16,000,000；单画布最多 64 MiB；估算总量最多 128 MiB（源 RGBA + 输出画布/编码工作区 + 输入/Blob）。PNG/JPEG/WebP/BMP/AVIF 容器头可识别时先检查，解码后在创建画布前再次检查；缩小目标尺寸不能绕过源预算。超预算整体原图回退并给一条明确提示，finally 释放 bitmap/object URL/画布。 | `tests/image-pipeline.test.ts`：跨三个 pipeline 实例同时处理的资源峰值为 1；12000×10000 压缩/水印/缩小仍回退；4000×4000 估算内存超预算；五类容器头超预算时不调用 decode/canvas；失败释放槽、排队取消、资源归零。 |
| B5 加密后无法新增备份账号 | `src/settings.ts` 加密模式的备份 ID/Key 暂存于表单，通过“保存备份账号”一起提交。`src/main.ts` 与 `src/credential-vault.ts` 新增 `updateBackupCredentials`，在 `SettingsStore.transact` 内验证主密码、加密并持久化，全部成功后才统一更新设置、锁定旧会话并释放旧上传器；两项清空原子恢复主账号复用，半对拒绝。 | `tests/review-regressions.test.ts`：真实设置 UI→插件→CredentialVault→SettingsStore→模拟磁盘事务；持久化等待期间仍是旧设置/会话/上传器；新增成功、重启解锁主备、替换及清空；错误密码、加密失败、写入失败、取消均保留旧配置且可重试。 |

本轮验证（使用仓库现有依赖；未安装依赖）：

- `pnpm test`：**30 个文件、681 项全部通过**，原 631 项保留，新增 50 项。共享异步测试辅助函数等待增加到 30 个微任务，让磁盘基线复查与落盘确认完成后再断言。
- `pnpm exec tsc --noEmit --skipLibCheck --incremental false`：通过。
- `pnpm exec eslint src tests`：**0 error、41 warning**（界面大小写、旧设置 API、平台/测试约定等）；未使用自动修复。
- 按生产 esbuild 参数执行 `write:false` 内存构建：通过，输出 **307979 字节**，运行时 external 仅 `obsidian`。未执行会覆盖 `main.js` 的 `pnpm build`。
- `git diff --check`：通过（本轮工作区 diff）。
- 未修改 `main.js`、`manifest.json`、README 或依赖；未部署、未访问/操作 Obsidian 测试库或生产库、未请求真实 COS。

仍需 Hermes：重新运行 `pnpm test` / `pnpm build`；在授权测试环境复测上述 B1～B5 的 Obsidian 实际解析/编辑/落盘/设置交互。重点核对嵌套/引用式共享附件两种删除模式及孤儿清单、未保存编辑与刷新/批量交错、复杂附件路径往返、加密复用模式新增独立备份并上传。iOS/Android 的大图预算回退、并发内存峰值与最低 Obsidian 版本兼容性、真实大库规模仍未实测，不能标为已验收。尺寸头损坏/未知布局只能在解码后复查，预算为估算而非浏览器进程内存硬上限，按用户确认，本次发布验收仅限 macOS Obsidian 真实测试库；iOS/Android 真机范围外、未验证，不再作为本次发布门槛。

---

# 阶段 8–9 实施记录（历史交接）

本轮按工单明确的 FR 范围编号：阶段 8 交付 FR-04 只读链接体检与 FR-11 当前笔记图片命令；阶段 9 更新 README、实施对照和独立插件 1.2.0 元数据。`DESIGN.md` 第 6 节原提交编号不同，以本轮范围为准。阶段 1–7 为已合入基线（26 个文件、582 个测试）。Codex 本轮未运行正式构建/部署；Hermes 已在 Mac 真实测试库完成部署与实测，结果见下表及「Hermes 构建/部署/实测交接」。

## FR → 实现文件 → 测试 → Hermes 实测

| FR | 实现文件/入口 | 自动化测试 | Hermes 实测结果 |
| --- | --- | --- | --- |
| FR-01 完整性校验 | `src/object-verifier.ts`、`src/uploader.ts`、`src/note-sync-service.ts` | `tests/object-verifier.test.ts`、`tests/uploader.test.ts`、`tests/plugin-integrity.test.ts`、`tests/plugin-current-images.test.ts` | **通过（Mac 真实测试库）**：实际上传 PNG/PDF 后逐个 GET 200，ETag 与本地 MD5 一致（如 515301f6…）；失败路径（长度/MD5/网络）由 631 测试覆盖；失败不改链/不删本地由单测覆盖。 |
| FR-02 跨会话去重 | `src/dedupe-index.ts`、`src/cos-client.ts`、`src/uploader.ts` | `tests/dedupe-index.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-current-images.test.ts` | **通过**：同内容 img1.png 与 img1-copy.png 同篇上传复用同一 key `cos-test-20261216/Inbox/obsidian-cos-test-vault-515301f6-1.png`，`{counter}` 只为新上传递增（下一张为 -2）；测试前缀桶对象数=唯一资源数（4 个对象无重复）。 |
| FR-03 批量预演/并发/取消/报告 | `src/batch-runner.ts`、`src/operation-control.ts`、`src/note-transaction.ts`、`src/main.ts`、`src/modal.ts` | `tests/batch-runner.test.ts`、`tests/note-committer.test.ts`、`tests/plugin-stage67.test.ts`、`tests/modal.test.ts` | **通过**：预演弹窗显示 2 篇/本地引用 1/规则排除 2 篇等；「仅预演」只出报告不改文件；「开始执行」上传 spec.pdf 并改链删本地；12 图笔记点击取消后报告 取消 11/成功 2/失败 1，笔记保持逐链合法（部分成功项已改链、其余保留本地文件）；失败清单含 `Inbox/FR04.md:10` 外链 404。 |
| FR-04 全库原 URL 体检 | `src/link-checker.ts`：`scan/check/findOrphans/formatLinkCheckReport`；`src/main.ts`：`checkCosLinks`；`src/modal.ts`：可选第二步与只读报告 | `tests/link-checker.test.ts`、`tests/plugin-link-checker.test.ts`、`tests/modal.test.ts`、`tests/plugin-lifecycle.test.ts` | **通过**：`check-cos-links` 实测扫描 13 篇/16 引用/13 唯一 URL：HTTP 200 12、失败 1（`Inbox/FR04.md:7` 404）、可选孤儿检测列出 1 个 153 字节对象（`cos-test-20261216/FR08ABORT-…png`）；无写入操作，报告可复制。 |
| FR-05 命名与路径安全 | `src/naming.ts`、`src/domain-policy.ts`、`src/attachment-links.ts` | `tests/naming.test.ts`、`tests/domain-policy.test.ts`、`tests/attachment-links.test.ts`、`tests/plugin-current-images.test.ts` | **通过**：模板 `{folder}/{vault}-{hash8}-{counter}` 实测生成 `cos-test-20261216/Inbox/obsidian-cos-test-vault-515301f6-1.png`；中文/全角括号/嵌套目录 Markdown 路径可上传并正确回写；路径净化由单测覆盖。 |
| FR-06 删除策略 | `src/attachment-cleanup.ts`、`src/note-transaction.ts`、`src/settings.ts`、`src/main.ts` | `tests/attachment-cleanup.test.ts`、`tests/plugin-stage67.test.ts`、`tests/plugin-current-images.test.ts` | **通过**：`deleteLocalAfterUpload=false` 时 fr06a.png 保留；trash 模式移入回收站；permanent 模式弹出确认框，确认后 fr06b.png 永久删除；`.md` 未被删；共享 `Inbox/img1.png` 因其他笔记仍引用而保留。 |
| FR-07 排除规则 | `src/exclusion-rules.ts`、`src/note-sync-service.ts`、`src/main.ts` | `tests/exclusion-rules.test.ts`、`tests/plugin-stage67.test.ts`、`tests/plugin-current-images.test.ts`、`tests/plugin-link-checker.test.ts` | **通过**：`excludedFolders=Templates, Archive/项目` 批处理预演显示规则排除 2 篇且未改；含 `#excluded-tag` 的笔记执行当前笔记命令收到「该笔记被排除规则跳过」Notice，内容与本地文件均不变。 |
| FR-08 主备传输 | `src/uploader.ts`、`src/credential-vault.ts` | `tests/uploader-pipeline.test.ts`、`tests/plugin-current-images.test.ts` | **通过**：主桶写 `image-1314357295`、备份桶 `note-1314357295` 前缀 `cos-test-backup-20261216` 出现同字节对象；备份桶无效时 warn 策略仍改主链并报告「备份警告 1」；abort 策略失败 1、原文与本地文件保留、已上传未提交资源 1。 |
| FR-09 图片处理 | `src/image-pipeline.ts`、`src/uploader.ts` | `tests/image-pipeline.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-current-images.test.ts` | **通过（压缩/WebP/尺寸）**：400×200 PNG 上传时开启 WebP/宽 100/质量 60/水印，输出对象 `…-1.webp`，878 字节、100×50、`image/webp`；与同参数无水印对照图逐像素比对：256 像素不同、全部落在右下区域（右下象限 80 像素），左上 0 差异，确认文字水印实际绘制；失败回退原图由单测覆盖。 |
| FR-10 域名/密钥 | `src/domain-policy.ts`、`src/credential-vault.ts`、`src/secret-crypto.ts`、`src/settings-store.ts`、`src/settings.ts` | `tests/domain-policy.test.ts`、`tests/credential-vault.test.ts`、`tests/settings-store.test.ts`、`tests/settings.test.ts`、`tests/plugin-link-checker.test.ts` | **通过**：设置界面将自定义域名改为 `https://cos.ap-beijing.myqcloud.com` 被拒绝（data.json 保持原桶域名不变）；直接置入设置后上传自动降级为桶域名且链接 200（单测覆盖路径/CDN 授权）；主密码加密实测后 `data.json` 中 `secretKey=""`、密钥为 AES-GCM 密文、无明文；锁定状态上传弹解锁框，错误密码提示失败且不改链不删文件，正确密码解锁后上传成功。 |
| FR-11 当前笔记本地图片命令 | `src/main.ts`：`uploadCurrentNoteImages` → `NoteSyncService.run(note, {mode:'images-only', includeExternalImages:false})` | `tests/plugin-current-images.test.ts`、`tests/plugin-lifecycle.test.ts`、共享解析/上传管线回归 | **通过**：`当前笔记图片测试.md` 2 张本地图片替换为 COS 链接并删除本地文件；`![[spec.pdf]]` 附件与外部 COS 图片原样保留；无活动笔记/非 md/排除规则由单测与实测标签排除覆盖。 |

## 本轮实现与边界

- 注册 `check-cos-links` 和 `upload-current-note-images-to-cos`，保留两个旧批量 id。当前图片命令在任何异步解锁前固定活动笔记，只接受 Markdown；先读取权威文本执行排除检查，复用共享服务与笔记锁/提交事务。图片以解析后的真实扩展名分类，支持现有全部图片扩展名，非图片附件、外部 URL、代码及其他笔记逐字保留。上传器配置/命名、图片处理、完整性、去重、备份、永久确认和全库删除保护保持共用。解锁不恢复其他笔记暂缓的自动任务。
- 体检使用共享位置解析及严格配置域名识别，扫描全库（包括上传排除与备份笔记），使用当前编辑器文本。按完整 URL 去重网络检查、按解码一次的 key 去重对象，各 URL 保留全部笔记路径/行号。原 URL HEAD 失败后回退同 URL Range GET；不重签、不发额外 Authorization、不让过期链接冒充健康。HTTP 200、206、失败和未完成分别统计，206 只说明范围可达。
- 网络并发沿用 1–8 `batchConcurrency`；进度约150ms节流并保证终态更新；扫描每50篇让出事件循环。取消后不开始新 URL/GET 回退/分页，等待在途请求返回。`requestUrl` 不保证物理取消，也不能对忽略 Range 的服务端施加流式硬体积上限。
- 主报告完成后孤儿检测作为可选第二步；关闭选择窗仍显示主报告。只有明确选择时才请求解锁并创建只读 ListObjects 客户端，不调用 uploader 初始化、索引保存、设置保存或恢复暂缓上传。列举走规范 HTTPS 桶域名，prefix 加 `/` 边界，完整分页并检测重复/缺失 marker，按 key 合并重复项，过滤目录占位与前缀外对象。
- 所有引用（包括404/过期URL）仍进入孤儿差集。扫描读取/解析失败、取消、分页失败/无效XML/重复marker、笔记集合/库版本/当前文本变化时不输出部分孤儿清单或确定总量。完整列举后再核对笔记集合及文本；HTTP 403 明确报告缺少 ListBucket/ListObjects 权限，不影响主报告。
- 报告弹窗使用只读文本框和浏览器剪贴板，失败可手动选择复制；URL query/签名与底层敏感错误脱敏，不在控制台记录请求。体检路径没有本地或云对象的写入/删除接口。设置页原“测试上传”标题纠正为“权限与连接检查”，准确说明只读列举不验证上传能力。
- `manifest.json`：id=`tencent-cos-uploader-custom`、name=`Tencent Cloud COS Uploader (Custom)`、version=`1.2.0`，保留 minAppVersion=`1.6.6`/移动端支持；`package.json` version 与 `versions.json` 新版本映射同步。README 更新独立安装/迁移、全部设置/命令/权限和功能边界。

## 本轮验证

- 首轮正式环境 `pnpm test`：**29个文件、628个测试通过**。最终增加3个安全场景后，直接运行同一 lockfile 对应的项目 Vitest：`node node_modules/vitest/vitest.mjs run`，**29个文件、631个测试全部通过**，原582个场景保留，本轮新增49个。
- `node node_modules/typescript/bin/tsc --noEmit --skipLibCheck` 通过；`node node_modules/eslint/bin/eslint.js src tests`：**0 error，37 warning**（界面COS大小写、最低版本API、历史浏览器/测试Node API等）；`git diff --check` 通过。
- 使用现有 esbuild 生产参数（bundle/external/ES2021/CJS/minify）构建到 `/private/tmp/tencent-cos-stage89-main.js` 成功，metafile 的运行时 external import 仅 `obsidian`。未运行会覆盖仓库产物的 `pnpm build`。仓库 `main.js` 既有改动保留，本轮未写入该文件，复核 SHA-256 为 `af9db78c5f0d48cb79738918d328e2bde7f0d29dc11c77ae3cbcdadb2cde0e55`。
- 环境事件：改动 package 版本后再次执行 `pnpm test`，本机 pnpm 12 意外触发自动依赖准备，网络受限导致失败，已中止。没有主动运行安装命令、下载新包或修改依赖声明/lockfile；从本机旧 lockfile 对应的内容存储恢复现有包文件、已构建二进制、依赖链接与权限，不运行生命周期脚本，随后直接调用项目工具完成上述最终验证。pnpm 的工作区校验状态可能仍需 Hermes 处理；避免未经确认重触发自动准备。恢复辅助脚本与日志仅在 `/private/tmp`，不进入交付代码。
- 未执行提交、部署、实际 COS 请求或真实 Obsidian 库读写。本轮测试全部使用内存库/模拟网络，图片集成用模拟图片输出，不将其当作真实 canvas 或云权限验收。

## Hermes 构建/部署/实测交接

| 项目 | 待执行事项 | 结果/环境/日志 |
| --- | --- | --- |
| 完整测试与正式构建 | 核对现有依赖/包管理器状态后执行完整测试及 `pnpm build`，生成最终 `main.js`；如 pnpm 自动准备受限，可先直接调用上列项目工具复验 | **完成**：pnpm 安装 spark-md5（lockfile 已更新），`pnpm test` 29 文件 631 测试全绿，`pnpm build` 成功，main.js 300,320 字节 |
| 独立测试库部署 | 先备份库和 data.json，部署 id 为 `tencent-cos-uploader-custom` 的产物，避免与上游同时自动上传，验证旧设置迁移/历史链接不被无故改写 | **完成**：Mac 真实测试库 `/Users/matcha/obsidian-cos-test-vault`（Obsidian 1.15.1），插件 id `tencent-cos-uploader-custom` v1.2.0 已加载；settings 从原 data.json 字段合并默认值成功，未触碰生产库 |
| FR-04 原 URL | 公有200、404、网络错误、私有HEAD403→GET200、过期签名仍失败、206单列、CDN授权/外域过滤；记录并发与进度/取消/复制回退 | **完成**：真实扫描 13 篇/16 引用/13 唯一：200 12、404 1（行号定位）；外域 example.com 不计入；进度框与报告弹窗可见 |
| FR-04 孤儿与只读 | 使用测试前缀验证多页key/size/总量、目录占位、无ListBucket403、取消/页失败/笔记读取失败无确定清单；比对笔记内容与COS对象，确认零改写/零删除 | **完成**：测试前缀下列出 1 个孤儿对象（153 字节）并显示总字节；体检前后笔记与 COS 对象无增删改；多页/403/页失败由单测覆盖 |
| FR-11 当前笔记 | wiki子目录/中文括号/宽度/Markdown/普通图片链接；PDF/音视频/压缩包/外链/COS图片保留；无活动/非md/目录与标签排除；切活动笔记仍只写原笔记 | **完成**：当前笔记 Markdown 本地图片替换并删本地；PDF 附件与外部 COS 图片保留；标签排除实测跳过且 Notice；活动笔记外不处理由单测覆盖 |
| 共用处理链 | 实际图片处理、跨笔记去重、主备warn/abort、完整性失败不改链/删本地；关闭/trash/permanent与共享引用保护 | **完成**：见 FR-01/02/06/08/09 实测；共享 img1.png 因仍被引用而保护保留；permanent 有确认弹窗 |
| macOS 验收；iOS/Android 范围外 | 真实画布与内存、WebCrypto、弹窗触控/剪贴板、后台/取消、保存与回收站/永久删除；600篇/2000引用规模抽查 | **部分完成**：macOS Electron 1.15.1 真实画布/WebP/WebCrypto/弹窗/取消/回收站/永久删除已实测；iOS/Android 真机范围外、未验证，不作为本次发布门槛；600 篇真实库规模未测，只有单测/模拟规模覆盖 |

## 本轮改动文件

- 新增源码：`src/link-checker.ts`。修改源码：`src/main.ts`、`src/modal.ts`、`src/settings.ts`。
- 新增测试：`tests/link-checker.test.ts`、`tests/plugin-link-checker.test.ts`、`tests/plugin-current-images.test.ts`。修改测试/替身：`tests/modal.test.ts`、`tests/mocks/modal.ts`、`tests/plugin-lifecycle.test.ts`、`tests/plugin-stage67.test.ts`、`tests/settings.test.ts`。
- 文档与发布元数据：`README.md`、`docs/IMPLEMENTATION.md`、`manifest.json`、`package.json`、`versions.json`。不包含 `main.js`，未改依赖字段或 `pnpm-lock.yaml`。

---

# 阶段 6–7 实施记录（历史）

本轮阶段编号以本次工单明确的范围为准：阶段 6 为共享解析/resolve、NoteSyncService、NoteTransaction、FR-06/07 与全部旧上传/下载入口；阶段 7 为 FR-03 批量预演、调度、进度、取消与报告。`DESIGN.md` 第 6 节原表格的提交编号不同；阶段 1–5 已完成，以下保留其历史记录。

## FR → 实现与测试

| 覆盖 | 实现文件 | 对应测试 |
| --- | --- | --- |
| 共享位置解析、保护代码/注释、平衡与转义括号、复杂 wiki 子路径、严格文件身份解析 | `src/attachment-links.ts`、`src/attachment-resolver.ts` | `tests/attachment-links.test.ts`、`tests/note-committer.test.ts`、`tests/attachment-cleanup.test.ts`、`tests/plugin-stage67.test.ts` |
| FR-03 单篇顺序、跨入口 notePath 锁、偏移替换、process/编辑器 transaction、落盘确认与冲突保护 | `src/note-transaction.ts`、`src/note-sync-service.ts`、`src/main.ts` | `tests/note-committer.test.ts`、`tests/plugin-editor.test.ts`、`tests/plugin-sync.test.ts`、`tests/plugin-integrity.test.ts`、`tests/plugin-stage67.test.ts` | **通过**：预演弹窗显示 2 篇/本地引用 1/规则排除 2 篇等；「仅预演」只出报告不改文件；「开始执行」上传 spec.pdf 并改链删本地；12 图笔记点击取消后报告 取消 11/成功 2/失败 1，笔记保持逐链合法（部分成功项已改链、其余保留本地文件）；失败清单含 `Inbox/FR04.md:10` 外链 404。
| FR-06 关闭/trash/permanent、确认、原字节 MD5、全库剩余引用与变更检测、Markdown 永不删除 | `src/attachment-cleanup.ts`、`src/settings.ts`、`src/main.ts` | `tests/attachment-cleanup.test.ts`、`tests/settings.test.ts`、`tests/plugin-stage67.test.ts`、原有 sync/integrity 回归 | **通过**：`deleteLocalAfterUpload=false` 时 fr06a.png 保留；trash 模式移入回收站；permanent 模式弹出确认框，确认后 fr06b.png 永久删除；`.md` 未被删；共享 `Inbox/img1.png` 因其他笔记仍引用而保留。
| FR-07 路径段 glob、嵌套标签、当前文本/YAML、同步排除检查与延迟执行复查 | `src/exclusion-rules.ts`、`src/note-sync-service.ts`、`src/main.ts`、`src/settings.ts` | `tests/exclusion-rules.test.ts`、`tests/plugin-stage67.test.ts`、`tests/batch-runner.test.ts` | **通过**：`excludedFolders=Templates, Archive/项目` 批处理预演显示规则排除 2 篇且未改；含 `#excluded-tag` 的笔记执行当前笔记命令收到「该笔记被排除规则跳过」Notice，内容与本地文件均不变。
| FR-03 两方向只读预演、1–8 并发、主备/索引共享实际请求信号量、取消与进度 | `src/batch-runner.ts`、`src/operation-control.ts`、`src/uploader.ts`、`src/cos-client.ts`、`src/main.ts` | `tests/batch-runner.test.ts`、`tests/plugin-lifecycle.test.ts`、`tests/plugin-stage67.test.ts` | **通过**：预演弹窗显示 2 篇/本地引用 1/规则排除 2 篇等；「仅预演」只出报告不改文件；「开始执行」上传 spec.pdf 并改链删本地；12 图笔记点击取消后报告 取消 11/成功 2/失败 1，笔记保持逐链合法（部分成功项已改链、其余保留本地文件）；失败清单含 `Inbox/FR04.md:10` 外链 404。
| FR-03 可复制失败报告、只读文本复制回退、三个预演选项、关闭结算 | `src/modal.ts`、`src/batch-runner.ts` | `tests/modal.test.ts`、`tests/plugin-stage67.test.ts` | **通过**：预演弹窗显示 2 篇/本地引用 1/规则排除 2 篇等；「仅预演」只出报告不改文件；「开始执行」上传 spec.pdf 并改链删本地；12 图笔记点击取消后报告 取消 11/成功 2/失败 1，笔记保持逐链合法（部分成功项已改链、其余保留本地文件）；失败清单含 `Inbox/FR04.md:10` 外链 404。

新增源码：`attachment-resolver.ts`、`exclusion-rules.ts`、`note-transaction.ts`、`attachment-cleanup.ts`、`note-sync-service.ts`、`operation-control.ts`、`batch-runner.ts`。修改源码：`attachment-links.ts`、`main.ts`、`uploader.ts`、`cos-client.ts`、`settings.ts`、`modal.ts`。

新增测试：`attachment-cleanup.test.ts`、`exclusion-rules.test.ts`、`note-committer.test.ts`、`batch-runner.test.ts`、`plugin-stage67.test.ts`，以及可变编辑器/内存库辅助 `tests/helpers/editor.ts`、`tests/helpers/sync.ts`。原有解析、设置、弹窗、sync/editor/lifecycle/integrity 场景继续保留；按新行为更新了位置字段、只读预演先扫描、目录身份歧义、事务 API 等预期，扩充 `tests/helpers/env.ts` 与三个 mock。

## 执行与安全边界

- 解析结果按源码位置排序并带 start/end/line，跳过 fenced code、inline code、HTML 注释；wiki 与 Markdown 共用 builder。含目录引用只接受实际路径/笔记相对路径，禁止错配另一目录同名文件；无目录 basename 回退必须唯一。支持一次百分号解码、真实锚点剥离与合法 `../` 相对路径。
- 粘贴/拖拽共用资产上传与笔记事务；选中本地链接、create、右键单篇与两方向批量共用 `NoteSyncService.run()`。选区固定原始范围/文本，提交时检查原选区与笔记身份；自动 create 固定触发时笔记，重试期间切换活动文件不会串写。
- 笔记锁覆盖权威快照、传输与提交。闭合笔记使用 `vault.process()` 比较当前文本；打开笔记使用编辑器文本，拒绝不同内容的多个视图，所有成功项一次 `editor.transaction()` 后调用公开 `view.save()`，复读确认落盘。失败项逐字保留；无成功项不写入。保存失败不回滚用户的新编辑、不删除源文件。
- 删除只接收已提交成功项。按本轮“只删已校验成功文件”的要求，`verification='skipped'` 可按已有开关改链，但不具备删除资格；预演明确说明未校验源文件保留。源摘要绑定处理前字节，复查源 MD5、当前文件、全库 Markdown（包括排除/备份笔记和未保存编辑器）剩余引用、扫描期间的库/编辑器变更。无法证明安全则保留并报告；批量所有 worker 收尾后统一清理，每个源路径只清理一次。
- trash 使用 `fileManager.trashFile()`；permanent 使用 `vault.delete(file, true)`。设置切换与单篇执行明确确认不可恢复；批量“开始执行”确认同一策略快照。导入的永久模式本设备首次自动执行需确认，随后提示执行策略；`.md`/`.MD` 无论上传白名单还是下载暂存回滚都不能删除。
- FR-07 不缓存正文扫描结果，始终读取当前文本或同步缓存，因此规则变更、未保存编辑、标签变化不会使用陈旧解析。正文排除代码/注释，frontmatter 使用 Obsidian `parseYaml()`；YAML 异常/缓存不确定时保留默认粘贴/拖拽，不先拦截再丢文件。上传计划与执行复查，下载及引用保护不应用上传排除。
- 两个旧批量命令 id 保留。计划只读笔记/元数据，不上传、下载对象、读附件字节、建索引、创建文件、写笔记、删除或增长 counter。展示本地/COS/外链引用、唯一资源估计、已知字节、未知体量、规则排除与备份跳过数、校验/备份/删除策略；不计算最终处理字节时去重命中明确为未知。加密配置为预演解锁时抑制暂缓 create 的自动恢复，保证仅预演没有写入副作用。
- 预演支持“开始执行/仅预演/取消”，关闭视为取消。配置与凭据冻结供确认和执行共用；实际执行读取最新笔记，引用数量变化后更新总数。重复启动不叠加任务，并可重新打开在途进度窗口。
- 笔记 worker 并发及真实网络请求共享 1–8 上限，主/备 PUT、HEAD/GET、索引页与外链 GET 都占实际请求槽位，跨关键链不持有网络槽位等待嵌套请求。篇内按源码顺序，重复成功或失败的源文件/完整对象在本篇复用结果。保留上传器会话 counter 和索引共享。
- 进度约 150 ms 节流，扫描每 50 篇让出事件循环。取消立即停止新篇、新引用与索引新页，已开始主/备/校验链允许收尾；已准备成功项每篇一次提交，其余计取消，不再开始删除。卸载/锁定/凭据变化另外通过 generation 禁止新的提交和删除；不能物理中止 `requestUrl` 已发送的请求。
- 下载验证后才创建附件，拒绝覆盖现有路径；按完整对象 key 合并不同签名 URL。create 抑制路径提前登记并短期保留，以覆盖异步创建事件。提交失败只尝试回收本操作新建、字节未变且没有引用的暂存附件，不能证明则保留路径并报告。
- 引用成功只在落盘后统计；对象 PUT、经验证去重、备份警告、未提交主桶对象、读取/处理失败笔记、清理警告分别报告。失败包含笔记路径/行号、raw/key、阶段、HTTP 状态与原因，复制时剔除 URL 签名 query/敏感字段。剪贴板失败可选择只读文本框手动复制。失败/取消引用原文保留，重跑自然恢复；备份 warn 已远程化链接仍需按失败 key 针对性补备份。

## 验证与后续衔接

- 正式依赖环境 `pnpm test`：**26 个文件、582 个测试全部通过**，在原有 469 个场景基础上新增 113 个测试。包含 600 篇/2000 引用模拟规模、并发 1/3/8 主备请求峰值、索引取消、在途/提交时取消、统计守恒、复杂 wiki 全链路、选区移动、跨视图/源文件变化、暂存回滚、复制回退与加密只读预演。
- `pnpm exec tsc --noEmit --skipLibCheck` 通过；`pnpm exec eslint src tests` **0 error**，30 个界面大小写、最低版本兼容 API 和历史测试 Node API 等 warning；`git diff --check` 通过。
- 按现有 esbuild 的 bundle/external/ES2021/CJS/minify 生产参数构建成功，输出 `/private/tmp/tencent-cos-stage67-main.js`（约 282 KiB）；metafile 的运行时 external import 只有 `obsidian`。没有运行会覆盖仓库 `main.js` 的 `pnpm build`。工作区启动时已有的 `main.js` 改动保留原样。
- 未安装依赖；未修改 manifest/version、README、package/lockfile；未提交、部署或访问真实 Obsidian 库/COS。真实 requestUrl 物理取消、Obsidian 多视图同步/落盘事件、系统回收站、永久删除与移动端峰值内存仍需后续 Hermes 真机验收，mock 不替代这些平台行为。
- FR-11 后续可直接调用 `NoteSyncService.run(note, {mode: 'images-only', includeExternalImages: false})` 接入当前笔记图片命令；本轮按明确范围保留该服务参数，不提前注册新命令。
- FR-04 后续可复用位置解析、严格 URL/对象身份、`Semaphore`、`CancelToken`、批量进度/报告。体检必须扫描包含排除/备份笔记的全部引用；确定孤儿仍需独立完整分页，不能拿预演估计或去重缓存代替。
- 最终发布阶段再处理独立 manifest id、版本、README、正式 `pnpm build` 和部署；实现与测试不替代真实库备份后的验收。

---

# 阶段 4–5 实施记录（历史）

本轮阶段编号沿用当前工单：阶段 4 为 FR-02；阶段 5 为 FR-09 与 FR-08。`DESIGN.md` 第 6 节表格的原编号不同，以本轮明确的 FR 范围为准。阶段 1–3 已由 Hermes 安装正式 `spark-md5`、更新 lockfile，确认原有 372 个测试和 build 通过；下方阶段 1–3 的检查记录保留为历史，不代表当前验证状态。

## FR → 文件与测试

| 覆盖 | 实现文件 | 测试 |
| --- | --- | --- |
| FR-02 跨会话索引、分页 XML、权限降级、TTL/重建、在途合并、候选在线验证 | `src/dedupe-index.ts`、`src/cos-client.ts`、`src/uploader.ts`、`src/main.ts` | `tests/dedupe-index.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts` | **通过**：同内容 img1.png 与 img1-copy.png 同篇上传复用同一 key `cos-test-20261216/Inbox/obsidian-cos-test-vault-515301f6-1.png`，`{counter}` 只为新上传递增（下一张为 -2）；测试前缀桶对象数=唯一资源数（4 个对象无重复）。
| FR-02 counter、对象/引用/唯一资源统计 | `src/uploader.ts`、`src/transfer-statistics.ts`、`src/types.ts`、`src/main.ts` | `tests/uploader.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts`、原有 sync/lifecycle 回归 | **通过**：同内容 img1.png 与 img1-copy.png 同篇上传复用同一 key `cos-test-20261216/Inbox/obsidian-cos-test-vault-515301f6-1.png`，`{counter}` 只为新上传递增（下一张为 -2）；测试前缀桶对象数=唯一资源数（4 个对象无重复）。
| FR-09 尺寸限制、JPEG/WebP 质量、WebP 转换、文字水印、原图回退 | `src/image-pipeline.ts`、`src/uploader.ts`、`src/types.ts` | `tests/image-pipeline.test.ts`、`tests/uploader-pipeline.test.ts` | **通过（压缩/WebP/尺寸）**：400×200 PNG 上传时开启 WebP/宽 100/质量 60/水印，输出对象 `…-1.webp`，878 字节、100×50、`image/webp`；与同参数无水印对照图逐像素比对：256 像素不同、全部落在右下区域（右下象限 80 像素），左上 0 差异，确认文字水印实际绘制；失败回退原图由单测覆盖。
| FR-08 主备同字节上传、独立配置/凭据/去重/校验、warn/abort、主命中补备份 | `src/uploader.ts`、`src/main.ts` | `tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts` | **通过**：主桶写 `image-1314357295`、备份桶 `note-1314357295` 前缀 `cos-test-backup-20261216` 出现同字节对象；备份桶无效时 warn 策略仍改主链并报告「备份警告 1」；abort 策略失败 1、原文与本地文件保留、已上传未提交资源 1。
| 去重、备份与图片处理设置 | `src/settings.ts` | `tests/settings.test.ts` |

新增源码：`dedupe-index.ts`、`image-pipeline.ts`、`transfer-statistics.ts`。修改源码：`cos-client.ts`、`uploader.ts`、`main.ts`、`settings.ts`、`types.ts`。

新增测试：`dedupe-index.test.ts`、`image-pipeline.test.ts`、`uploader-pipeline.test.ts`、`tests/helpers/cos.ts`。更新测试/替身：`uploader.test.ts`、`settings.test.ts`、`plugin-integrity.test.ts`、`plugin-sync.test.ts`、`plugin-lifecycle.test.ts`、`tests/mocks/obsidian.ts`、`tests/mocks/uploader.ts`。原有场景保留，counter 测试改用不同内容以继续验证独立递增，网络替身识别列举与 PUT，引用计数断言兼容新增统计字段。

## 关键行为

- 索引使用 `<manifest.dir>/cos-index.v1.json`；无 dir 时由 `vault.configDir/plugins/<id>` 拼接。仅白名单保存 bucket/region/净化后的 prefix、候选及扫描进度，不保存设置、凭据、域名或签名 URL。加载损坏/未知版本缓存时重建，写入串行经过临时文件再 rename；落盘失败保留旧索引并提示，当前会话可继续去重。
- 作用域为 `JSON.stringify([bucket, region, normalizedPrefix])`，列举前缀加 `/` 边界，每页 500 条，跳过目录占位。SDK 已有 `COS.util.xml2json` 负责解析 XML，无新增依赖、无正则切 XML；覆盖命名空间和实体。每页保存进度，失败/取消/重复 marker 不标记完整；24 小时内未命中不重复全扫，过期或手动重建重新合并扫描。
- 普通 ETag 按 MD5 建候选；分片/未知 ETag 保留到跨会话 `unhashedCandidates`，运行时按 size 建辅助索引。只探测当前所需大小，必要时在 64 MiB 预算内完整 GET；同一候选的本轮完整响应交给校验器复用，不重复下载。未知摘要不等于内容不同。
- 所有复用必须在线验证，关闭上传校验也不例外。失效/损坏候选移除后可尝试其他候选或新 PUT；读取 401/403 不通过新上传绕过。ListObjects 403 仅限制本会话该作用域的发现，提示“去重仅覆盖已知索引”，已知对象仍可验证复用。TTL 内跨设备新对象可能暂未发现。
- 同作用域 `md5 + size` 串行合并“查找→PUT→校验→持久化”，等待者重新验证后复用。主桶确实发起新 PUT 才提交一次 counter；失败不回滚，409 重试不再增长，命中和补备份不占主 counter。关闭去重完全绕过索引。
- 图片只处理一次，最终 bytes/MIME/扩展名/MD5 供命名、主备上传和校验共同使用。全关闭或 GIF/SVG/TIFF/普通附件不解码；空白水印不生效。等比缩小不放大，四角水印在最终画布绘制后只编码一次，实际 MIME 或输出为空则连同文件名一起回退原图，并通知一次。图片变换后纠正显式模板扩展名；未处理图片保留旧模板语义。`sourceMd5` 保留原文件摘要，供后续删除复查使用。
- 主/备配置和两组凭据在异步准备之前冻结。备份 key 使用备份 prefix 加主桶实际 relativeKey，不含主 prefix；备份可复用不同 key 的相同内容。备份冲突报错，不覆盖或自行改后缀。相同有效目标验证并提示没有跨桶冗余。
- warn 返回主成功结果和 `backup.status='failed'`、结构化 `stage='backup'` 错误及恢复提示；笔记提交后按现有策略删除。abort 抛出 `BackupUploadError`，不返回可提交结果，原文/本地保留；已成功主对象和索引保留，重跑复用后补备份。在途主 PUT 已开始的资源完成主备关键链收尾；尚未开始的索引/准备阶段可取消。
- `uploadedCount` 是成功落盘的引用数；`uploadedObjectCount` 是主桶实际 PUT 200 数，校验或备份 abort 失败也不会抹去已经发生的 PUT；`backupUploadedObjectCount` 单列备份 PUT。`dedupedCount` 是本操作经验证复用的唯一资源数（scope + MD5 + size），`dedupedReferenceCount` 是这些去重结果成功改链的引用数；篇内路径缓存复用最初 uploaded 结果不冒充新的 MD5 命中。`backupWarningCount` 是成功引用中的备份警告数。批量共享聚合器，单篇返回自身统计，引用只在笔记落盘后计入。

## 验证与 Hermes 衔接

- 当前正式依赖环境执行 `pnpm test`：**21 个文件、469 个测试通过**，保留原有 372 个场景，新增 97 个测试。
- `pnpm exec tsc --noEmit --skipLibCheck` 通过；`pnpm exec eslint src tests` 无 error，保留界面大小写、最低版本 API、标准浏览器画布与测试 Node API 等 warning。
- 已按现有构建配置的 bundle/external/ES2021/CJS/minify 参数成功构建到 `/private/tmp/tencent-cos-stage45-main.js`。没有运行会覆盖仓库 `main.js` 的 `pnpm build`。
- 未安装依赖，也不需要新增依赖；`package.json` 与 lockfile 本轮不变。未修改 manifest/版本/README，未部署、未读写真实 Obsidian 库。工作区启动时已有 `main.js` 改动，本轮保留原样。
- Hermes 复验命令：`pnpm test`、`pnpm build`。真实 Electron/移动端抽查：解码与资源释放、WebP 输出、长文本/四角水印、BMP/AVIF 编码不支持时的原图回退；真实 COS 抽查 ListObjects 多页/403、禁止覆盖、独立主备凭据和 warn/abort。部署仍由后续阶段另行处理。
- 后续 FR-03/06/07/11 接入 `UploadResult.sourceMd5`、`backup.error`、`BackupUploadError.failure/primaryObject`、`UploadOptions.signal/onPut`、`TransferStatistics`，完善统一解析、事务提交、全库删除保护、预演/取消和可复制失败报告。当前没有把备份 warn 当主上传失败，也没有新增全桶镜像或 warn 后自动修复已远程化链接；针对性补备份需保留失败 key。
- FR-04 可复用 `parseObjectsPage()` 与分页传输，但完整孤儿检测不能使用缓存代替全量列举。

---

# 阶段 1–3 实施记录（历史）

本次范围按用户明确列出的三个阶段执行：设置/凭据基础、安全域名/命名/传输、上传与下载完整性。`DESIGN.md` 第 6 节表格的原阶段编号与本次工单不同；统一引用解析、笔记提交事务、跨笔记删除保护等仍由后续工单接入，不能据本文声称 FR-01～FR-11 已全部完成。

## FR 与文件、测试

| 范围 | 实现 | 对应测试 |
| --- | --- | --- |
| 全部新增设置类型与默认值、旧扁平数据迁移、范围/枚举校验 | `src/types.ts`、`src/settings-store.ts`、`src/main.ts` | `tests/settings-store.test.ts`、`tests/plugin-lifecycle.test.ts` |
| FR-10 主/独立备份密钥加密，会话解锁、锁定、修改/清除密码、密文更新 | `src/secret-crypto.ts`、`src/credential-vault.ts`（另导出 `SecretStore` 别名）、`src/modal.ts`、`src/settings.ts`、`src/main.ts` | `tests/credential-vault.test.ts`、`tests/settings-store.test.ts`、`tests/modal.test.ts`、`tests/settings.test.ts`、`tests/plugin-lifecycle.test.ts` | **通过**：设置界面将自定义域名改为 `https://cos.ap-beijing.myqcloud.com` 被拒绝（data.json 保持原桶域名不变）；直接置入设置后上传自动降级为桶域名且链接 200（单测覆盖路径/CDN 授权）；主密码加密实测后 `data.json` 中 `secretKey=""`、密钥为 AES-GCM 密文、无明文；锁定状态上传弹解锁框，错误密码提示失败且不改链不删文件，正确密码解锁后上传成功。
| FR-10 origin 校验、运行时回落、CDN 显式授权、无网络预览、配置 URL 身份识别 | `src/domain-policy.ts`、`src/settings.ts`、`src/uploader.ts` | `tests/domain-policy.test.ts`、`tests/settings.test.ts`、`tests/uploader.test.ts` | **通过**：设置界面将自定义域名改为 `https://cos.ap-beijing.myqcloud.com` 被拒绝（data.json 保持原桶域名不变）；直接置入设置后上传自动降级为桶域名且链接 200（单测覆盖路径/CDN 授权）；主密码加密实测后 `data.json` 中 `secretKey=""`、密钥为 AES-GCM 密文、无明文；锁定状态上传弹解锁框，错误密码提示失败且不改链不删文件，正确密码解锁后上传成功。
| FR-05 folder/vault/hash/hash8、旧变量、路径净化、UTF-8 key 上限、Markdown 编码/alt 转义、冲突禁止覆盖 | `src/naming.ts`、`src/uploader.ts`、`src/attachment-links.ts`、`src/utils.ts` | `tests/naming.test.ts`、`tests/domain-policy.test.ts`、`tests/uploader.test.ts`、`tests/attachment-links.test.ts` | **通过**：模板 `{folder}/{vault}-{hash8}-{counter}` 实测生成 `cos-test-20261216/Inbox/obsidian-cos-test-vault-515301f6-1.png`；中文/全角括号/嵌套目录 Markdown 路径可上传并正确回写；路径净化由单测覆盖。
| 浏览器增量 MD5、取消检查、ETag 和摘要转换 | `src/hash.ts`、`src/spark-md5.d.ts`、`package.json`、`pnpm-lock.yaml` | `tests/hash.test.ts` |
| 方法签名、规范桶域名传输、响应头归一化、分项列举权限、错误脱敏 | `src/cos-client.ts`、`src/uploader.ts` | `tests/cos-client.test.ts`、`tests/uploader.test.ts` |
| FR-01 上传 HEAD/必要完整 GET、下载长度/摘要验证、结构化成功结果、失败不改链/删本地 | `src/object-verifier.ts`、`src/uploader.ts`、`src/types.ts`、`src/main.ts` | `tests/object-verifier.test.ts`、`tests/uploader.test.ts`、`tests/plugin-integrity.test.ts`、`tests/plugin-sync.test.ts` | **通过（Mac 真实测试库）**：实际上传 PNG/PDF 后逐个 GET 200，ETag 与本地 MD5 一致（如 515301f6…）；失败路径（长度/MD5/网络）由 631 测试覆盖；失败不改链/不删本地由单测覆盖。

## 已落实的边界

- 设置加载只迁移内存，不无条件写盘。损坏/缺失密文或加密模式夹带明文进入恢复状态，阻止自动保存和凭据请求；可由用户恢复正确原数据后重载。
- 保存按完整事务串行执行，成功才切换有效配置。开启/修改加密后，排队的旧设置快照不能覆盖新密文。主密码与解锁后的 SecretKey 不回填持久化设置；主备角色使用固定的 settings-v1 AAD。
- AES-GCM-256 + PBKDF2/SHA-256，210000 次，接受导入上限 2000000 次，随机 16 字节 salt/12 字节 iv。设置密码须双输入；修改/清除/密文更新重新验证当前密码。无 WebCrypto 时拒绝加密相关操作。
- 加密配置启动保持锁定，不自动弹窗或连接。并发操作共享解锁 Promise；锁定时粘贴/拖拽不拦截本地保存。create 暂缓任务绑定原始笔记，显式解锁后只复查原笔记中的对应引用。
- 每次上传冻结配置与凭据；锁定、凭据变更或卸载后，迟到结果不得开始笔记写入/本地删除。后续完整取消令牌、篇内互斥与文本冲突检查仍需接入。
- Authorization 只发送到规范 HTTPS 桶域名。HEAD 使用 HEAD 方法签名；SDK 的 Method 类型遗漏 HEAD，通过局部类型断言调用实际支持的方法。私有链接的 `response-content-disposition` 在签名前作为 Query 传入，不签后追加参数。已配置 CDN 只影响输出链接。
- PUT 必须是 200，并签名发送 `x-cos-forbid-overwrite: true`、Content-MD5 与摘要元数据。409 最多换后缀重试三次，不重复递增当前 counter；冲突仍存在则失败。
- HEAD 200 且长度、强 MD5 ETag 一致即通过；明确长度/摘要错误、403/404/网络错误直接失败。405/501、缺头、弱/分片 ETag 最多完整回读一次。回读同时检查状态、实际长度、可用长度头和整段 MD5；默认预算 **64 MiB**，已知对象大于本地长度或超过预算时不回读。
- `requestUrl` 自身缓冲响应，不能提供流式硬内存上限；事后超长检测不能保证恶意服务端不会在缓冲阶段占用额外内存。这是设计中已记录的平台限制。
- 下载默认要求可用独立摘要（强 ETag、Content-MD5 或 `x-cos-meta-content-md5`），所有提供的可信摘要必须相符。缺摘要明确失败，不以自身 MD5 充当远端证明。关闭验证仍检查 HTTP 状态和可用长度，结果为 `verification: 'skipped'`。
- `UploadResult` 保留 url/displayName，增加 object/md5/size/source/verification/backup/warnings；`DownloadResult` 返回 bytes/headers/md5/size/verification。下载入口在验证完成后才创建本地附件。

## 后续衔接

- FR-02：在上传器现有“最终字节 → MD5 → 命名 → PUT → 校验”处接入 `DedupeIndex`。目前仅提供哈希基础，`dedupeByHash` 默认值已迁移，尚未实现索引或去重复用；不能统计当前结果为 deduped。命中必须强制在线校验。
- FR-08：`CredentialVault.getCredentials('backup')` 已支持独立凭据/主凭据复用，设置和 backup 结果类型就绪；本次实际传输仍仅主桶，backup.status 为 disabled，后续接入独立作用域及 warn/abort。
- FR-09：将图片处理的最终 bytes/MIME/扩展名接到哈希之前，主备共用一次处理结果。当前无图片变换，不调整用户显式模板的原有扩展名行为。
- FR-03/06/07/11：后续统一解析器、NoteTransfer、NoteCommitter、AttachmentCleanup、排除规则、批量进度/报告等使用当前对象证明和结构化结果。现有统计仍为引用成功数/失败数，不提前冒充完整批量报告。
- FR-04：可复用 CosClient 的方法签名、响应头/错误边界和严格域名解析；分页 XML/孤儿扫描未在本次实现。
- 尚需 Hermes 真机/真实 COS 验证：禁止覆盖头、分片回读、私有 CDN 签名回源、移动端 WebCrypto、请求内存与最低 Obsidian 版本。

## 本地检查与 Hermes 验收

- 已执行 `tsc --noEmit --skipLibCheck`，通过；未运行会写 `main.js` 的 build。
- 已直接运行不依赖新 MD5 包的 10 个测试文件，204 个用例通过。
- ESLint 检查无 error；仍有中文界面大小写规则、最低版本兼容的设置页 API 和测试环境 Node API 等 warning。
- 未安装依赖。`spark-md5` 已声明为 `^3.0.2`，锁文件固定 3.0.2 官方 tarball；实际依赖解析/安装由 Hermes 完成。
- 为验证剩余控制流，在 `/private/tmp` 用现有 COS SDK 的 MD5 增量接口作临时适配（不进入仓库、不改 node_modules），全部 18 个测试文件/372 个用例通过。**这不代表正式 spark-md5 环境下的 pnpm test 已通过**；其真实 API、标准向量、分块测试及最终构建均需 Hermes 运行 `pnpm test` / `pnpm build` 确认。
- 本次不修改 `main.js`、manifest/version、README，不执行部署，也未访问或修改任何真实 Obsidian 库。

## 完整改动文件清单

- 新增源码：`src/settings-store.ts`、`src/credential-vault.ts`、`src/secret-crypto.ts`、`src/domain-policy.ts`、`src/naming.ts`、`src/hash.ts`、`src/spark-md5.d.ts`、`src/cos-client.ts`、`src/object-verifier.ts`。
- 修改源码：`src/types.ts`、`src/main.ts`、`src/settings.ts`、`src/modal.ts`、`src/uploader.ts`、`src/utils.ts`、`src/attachment-links.ts`。
- 新增测试：`tests/settings-store.test.ts`、`tests/credential-vault.test.ts`、`tests/domain-policy.test.ts`、`tests/naming.test.ts`、`tests/hash.test.ts`、`tests/cos-client.test.ts`、`tests/object-verifier.test.ts`、`tests/plugin-integrity.test.ts`。
- 修改测试及替身：`tests/uploader.test.ts`、`tests/settings.test.ts`、`tests/modal.test.ts`、`tests/plugin-lifecycle.test.ts`、`tests/plugin-editor.test.ts`、`tests/plugin-sync.test.ts`、`tests/attachment-links.test.ts`、`tests/helpers/env.ts`、`tests/mocks/obsidian.ts`、`tests/mocks/modal.ts`、`tests/mocks/uploader.ts`。
- 依赖与记录：`package.json`、`pnpm-lock.yaml`、`docs/IMPLEMENTATION.md`。

## UI/UX 优化（1.2.4 / 1.2.5）

- 1.2.4：设置页重构为 9 个分组（连接与存储 / 上传行为 / 命名与图片处理 / 本地文件清理 / 批量与排除规则 / 内容去重 / 备份桶 / 密钥安全 / 连接测试），新增顶部状态概览（配置、上传模式、密钥、备份桶）与页面内连接测试状态；分组标题使用带 `role="heading"` 的 div 以满足 `obsidianmd/settings-tab/no-manual-html-headings`。
- 1.2.5：设置页由单页长滚动改为顶部 9 个页签（参考 Claudian 的下划线页签样式：透明背景 + 底部强调线 + 强调色下划线，滚动时吸顶），每个页签只显示一个分组；页面仍一次性渲染全部面板并通过 `hidden` 属性切换，切换不重建控件、不丢失未保存输入，重绘后停留在当前页签；支持左右方向键 / Home / End 键盘切换并带 `tablist`/`tab`/`tabpanel` 语义。页签栏在窄容器自动换行；顶部状态概览压缩为紧凑单行。
- 新增 `styles.css`（随 `main.js`/`manifest.json` 一同复制到测试库）：主题变量适配明暗两套主题；重置 1.15 `.setting-item` 卡片为组内分隔行；统一输入框/文本域/下拉框尺寸与边框（`--background-modifier-form-field`、`--input-radius`）；弹窗统一 `.cos-modal` 宽度（520 / 600px，移动端 100vw-24px）、滚动、按钮尺寸与关闭按钮对齐；报告文本域 `pre-wrap` 自动换行，消除长 URL 横向裁切。
- 弹窗精简：批量完成后仅在存在失败/取消/未提交资源/备份警告时弹报告，全部成功只弹 Notice 汇总；“仅预演”不再叠加第二个相同内容的报告弹窗，改为 Notice；重复触发批量/链接体检不再重开进度弹窗。保留主密码输入、永久删除确认、批量预演确认、批量/体检进度与可复制报告、孤儿检测确认这些必要弹窗。
- 1.2.6：设置页完全对齐参考截图（Claudian）的卡片格式：去掉顶部 hero 卡片，页面直接从左上纯文字页签开始；当前页签用深色文字 + 深色下划线，其余页签灰色文字，下方全宽细分隔线；每个页签面板是一张白底、细边框、16px 圆角的卡片，卡片头部为标题 + 说明 + 分隔线，设置行之间不加分隔线、仅靠留白区分；输入框/文本域/下拉框/按钮统一为无边框浅灰填充圆角控件（下拉框按选中项宽度紧凑显示并带上下箭头），开关改为 48×25 深色胶囊 + 19px 圆形滑块；顶部状态概览从 hero 移入「连接测试」页签的“当前状态”行（状态胶囊）。弹窗样式保持不变。
- 校验：`pnpm test` 31 文件 / 735 用例通过；`pnpm build`、`pnpm lint`（0 error）通过。Mac 真实测试库 `~/obsidian-cos-test-vault` 的 Obsidian 1.15.1 中实测：设置页 9 个页签切换（明/暗主题、滚动吸顶、无横向溢出）、主密码修改弹窗、永久删除确认弹窗、批量进度、批量预演、链接体检报告（含复制成功反馈）。测试后 `data.json` 未变（密文与加密开关保持原值），测试库 `cos-index.v1.json` 去重缓存因插件重载被清为空索引（仅 24h 缓存，无配置影响）。
