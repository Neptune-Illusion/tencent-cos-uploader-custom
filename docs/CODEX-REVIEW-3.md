# Codex 第三轮最终复核

## 结论：通过

**B1、B3 已修复，B4 已按用户明确指示落实本次验收范围调整；剩余阻塞数量：0。** 第二轮已关闭的 B2、B5 保持关闭，本轮完整回归通过，未发现需要重新打开它们的问题。

审核日期：2026-12-16。审核对象：当前分支 HEAD `e7e413ee5c477ba8f4d14d808da38083b2643724`；重点检查修复提交 `07f6364` 和补充实测记录提交 `e7e413e`，对照 `docs/CODEX-REVIEW.md`、`docs/CODEX-REVIEW-2.md`。

本结论适用于用户确认的 **macOS Obsidian 真实测试库验收范围**。Hermes 的真实库复测由用户提供，并已记入 `docs/IMPLEMENTATION.md:1`；本轮独立核对代码、测试、构建产物与本机 Obsidian 原始解析代码，未操作真实库或请求实际 COS，不把离线验证称为本轮真机实测。iOS/Android、最低 Obsidian 版本和真实大库规模仍未验证。

本轮仅新增本报告，未修改源码、测试、其他文档、配置或构建产物，未安装依赖、提交或部署。

### 本轮独立验证

| 检查 | 结果 |
| --- | --- |
| `pnpm exec vitest run --no-cache` | **31 个文件、731 项测试全部通过**，包含 Markdown destination、删除保护、下载回滚、孤儿判断、下载路径往返及图片预算回归。 |
| `pnpm exec tsc --noEmit --skipLibCheck --incremental false` | **通过**。 |
| `pnpm exec eslint src tests --format json` | **0 error、41 warning**，未自动修复。 |
| 按当前生产配置执行 esbuild `write:false` 内存构建 | **通过**；与已提交 `main.js` 逐字节一致，均为 **309424 字节**；SHA-256：`15ad9a7452910cede3f34b90f4e595a748a3a29b567ac3a0c766cf5da65ec802`。运行时 external import 仅 `obsidian`。未执行会覆盖文件的 `pnpm build`。 |
| `git diff --check ba6dd3c..HEAD`、`git diff --check 9f5cfab..HEAD` | **均通过**；前轮指出的行尾空白已消除。 |
| Obsidian 原始解析代码交叉验证 | 只读提取本机 **Obsidian 1.15.1** 的 `worker.js`，在独立 JS 上下文解析当前源码生成的文本；另提取原始 `getFirstLinkpathDest/getLinkpathDest`，外围提供内存文件索引及路径辅助函数。**49 个场景通过**：B1 的 12 个直接/尖括号/嵌套转义与实体场景；B3 的 37 个 PNG/WebP/PDF 路径场景，包含同名文件。未加载真实库。 |

## 逐条 B1 / B3 / B4 复核

### B1：转义与实体路径保护——已修复，可关闭

**修复代码。** `src/attachment-links.ts:28` 扩展 ASCII 标点反斜杠转义；`:32` 的 `markdownDestination()` 对 Markdown destination 执行单层转义及实体还原，处理十进制、十六进制和命名实体，保留原文替换偏移。直接、尖括号、嵌套链接及引用式定义均走同一规范化逻辑；wiki 路径保留字面实体与百分号。

`destinationComplete` 将解析可靠性传给保护扫描；`src/attachment-links.ts:163` 对无法可靠解释的实体、非法码点等返回不完整。`src/attachment-cleanup.ts:34` 因此阻止删除或暂存回滚清理；`src/link-checker.ts:60` 与 `findOrphans()` 阻止发布确定孤儿清单。`src/note-sync-service.ts:49` 也跳过不完整的可替换目的地。`src/attachment-resolver.ts:13` 区分链接语法，清理、同步、预演和自动上传调用点均传入 `link.syntax`，未发现漏接导致 wiki 被误解码的调用点。

**回归测试。**

- `tests/markdown-destinations.test.ts:6` 覆盖全部 ASCII 标点转义及原始偏移；`:16` 覆盖 `\.`、`&#46;`、`&#x2E;`、`&period;` 的直接、尖括号、嵌套和引用式形式；`:22`、`:28` 覆盖单层解码、转义的 `&`、未知实体和非法码点的保守处理。
- `tests/review-regressions.test.ts:40` 在 trash/permanent 两种模式下，组合跨篇、排除笔记、磁盘/未保存视图和空的 `resolvedLinks`，确认上传成功后不调用任何删除接口。`:51` 使用不同的暂存目录，在下载提交冲突、未保存引用及滞后元数据组合下，断言 `STAGED_RETAINED` 并禁止删除。
- `tests/link-checker.test.ts:184` 起覆盖转义及实体形式的 COS 链接，明确断言 key 为 `assets/pic.png`，只把真正未引用对象列为孤儿；不可靠语法或编辑器与磁盘快照不一致时，不列举或不发布确定清单。

**原复现场景。** 第二轮的 `[![pic](assets/pic\.png)](https://example.com)` 与 `[![pic](assets/pic&#46;png)](https://example.com)` 现在均规范化为 `assets/pic.png`，与本机 Obsidian 原始解析器一致。原来的实体 COS URL 也归到正确对象 key。自动化回归覆盖了旧磁盘正文、未保存新引用、空元数据缓存的关键组合；用户提供的真实库共享附件保留结果与代码一致。原 B1 的误删及错误确定孤儿清单路径已关闭，本轮未发现该修复新增的阻塞问题。

### B3：下载 wiki 百分号编码——已修复，可关闭

**修复代码。** `src/attachment-links.ts:191` 按附件类型生成本地链接：图片使用完整原始路径 `![[...]]`，保留宽度；非图片继续使用 Markdown destination，按 `encodeURI` 与 Obsidian 的 `decodeURI` 边界配对，并以 `&amp;` 保护字面实体样式文件名。`src/attachment-resolver.ts:14` 对 wiki 不解码百分号，对 Markdown 只解码一层。

`src/note-sync-service.ts:98` 在创建文件前净化文件名中的 `#` 和图片 wiki 分隔符；取得最终附件路径后先调用 `assertLocalAttachmentPath()`，再标记下载和创建文件。不能安全表达的目录会在创建前失败并保留原文。成功后使用 `saved.path` 全路径生成链接，避免短文件名指向另一同名文件。

**回归测试。** `tests/review-regressions.test.ts:165` 覆盖 PNG/PDF 的下载、创建、提交和解析，包含空格目录、中文、括号、字面 `%`/`%20`/`%25`、实体样式及 URL 保留字符、其他目录同名文件。`:177` 起直接检查提交正文，按 wiki 字面目标或 Markdown 解实体加 `decodeURI` 得到精确库路径，再检查同一文件身份，已补上前轮仅用插件自身解析器往返的缺口。`:184`、`:190`、`:198` 验证净化或创建前拒绝，拒绝时不创建文件、不标记下载、不改原文。

**原复现场景。** `My attachments/pic.png` 和 `My attachments/图.png` 现在生成未编码 wiki 目标。独立离线交叉验证进一步覆盖 WebP，以及嵌套中文目录、字面百分号、括号、实体样式文件名和同名路径：本机 Obsidian worker 提取正确目标，原始解析方法在内存文件索引中返回同一目标文件。用户提供的 `My attachments/…webp` 真实库 `metadataCache` 复测与此一致。原 PDF 空格/括号修复也保持有效，未发现本次变更新增的阻塞问题。

### B4：移动端验收范围——调整已落实，可关闭

用户本轮明确确认本次验收仅限 macOS 真实测试库；第二轮报告也允许由项目明确调整并落实平台范围作为关闭条件。本次据此审核，不再沿用旧的移动端发布门槛。

- `docs/DESIGN.md:5` 明确本次验收平台、环境及移动端范围外/未验证状态；`:375`、`:459`、`:495`、`:509`、`:514` 同步调整图片处理、实测计划和发布条件，保留移动端运行时约束。
- `docs/IMPLEMENTATION.md:6`、`:16`、`:53`、`:105` 对应记录同一范围，并保留最低版本、真实大库和移动端尚未实测的事实。README 开头及英文说明也没有宣称移动端已验收。
- `manifest.json` 仍为 `isDesktopOnly=false`。对照第二轮基线，`src/image-pipeline.ts`、`tests/image-pipeline.test.ts` 与 manifest 均未变动；跨实例全局限 1、16,000,000 源像素、64 MiB 单画布、128 MiB 估算总量预算、尺寸头预检、回退与资源释放继续保留，相关回归本轮全部通过。

这次关闭的是按用户授权调整后的验收阻塞；移动端验证状态仍为未验证。文档范围与实现一致，没有通过移除预算或限流来降低实现约束。

## 新发现问题

**未发现新的阻塞问题。** B1/B3 原复现已解决；B4 已符合用户明确调整后的范围。当前阻塞统计为 **0 项代码阻塞 + 0 项本次范围内验收阻塞 = 0 项**。

## 非阻塞建议

1. **整理复测后的文档时态。** `README.md:88` 仍称 B1/B3“尚未重新部署到真实库复测”，与最新 `docs/IMPLEMENTATION.md:3`～`:6` 的补充实测记录不一致；`IMPLEMENTATION.md:12` 的“不更新 main.js”和 `:28` 的“本轮未部署”也应明确限定到实现阶段。最新记录已足以判断本次验收，不构成阻塞，但后续宜统一表述，避免读者误读交付状态。
2. **保留独立解析边界回归。** 现有原文断言已能发现前轮 wiki 编码问题；后续可将对应 Obsidian 版本和真实解析样例固化为可复用夹具，继续防止测试替身与宿主语义偏离。离线原始程序验证仍应与真实编辑器、文件系统验收分开记载。
3. **前轮非阻塞建议仍可后续处理。** 刷新部分失败后的“所有图片链接有效期已刷新”文案、固定微任务轮数的异步测试辅助函数等，不影响本轮三个剩余阻塞的关闭。
