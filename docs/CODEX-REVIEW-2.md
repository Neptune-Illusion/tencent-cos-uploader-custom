# Codex 第二轮代码复核

## 结论：仍有阻塞

**剩余 3 项阻塞：B1（P1）、B3（P2）、B4（P2，发布验收未完成）。B2、B5 已修复，可关闭。**

审核日期：2026-12-16。审核对象：`6ecd432b561c3a14bf2ec8d70ff81ea2ab1b9f98`，对照原报告 `docs/CODEX-REVIEW.md`、完整 `git diff 9f5cfab..HEAD`，重点检查最新修复提交 `6ecd432` 的源码、回归测试及构建产物。

原报告列举的简单嵌套图片、引用式共享附件、刷新期间编辑、PDF 空格/括号路径、大图画布与三任务并发、加密后新增备份账号场景，均已有对应修复或测试。但 B1 的保护扫描仍不能正确理解部分合法 Markdown 路径；B3 将 URL 编码应用于 wiki 链接，引入图片下载后链接断开的回归；B4 的移动端验收门槛仍未满足。681 项测试通过不能排除这些问题。

本轮仅写本文件，未修改源码、测试、其他文档、配置或构建产物。没有安装依赖、部署、操作真实 Obsidian 库或请求实际 COS。用户提供的 Hermes 测试与 Mac 实测结果作为外部验收信息；以下另列本轮独立验证，不将模拟或离线验证称为真机完整验收。

### 本轮独立验证

| 检查 | 结果 |
| --- | --- |
| `pnpm exec vitest run --no-cache` | **30 个文件、681 项全部通过**。 |
| `pnpm exec tsc --noEmit --skipLibCheck --incremental false` | **通过**。 |
| `pnpm exec eslint src tests --format json` | **0 error、41 warning**，未自动修复。 |
| 按现有生产 esbuild 参数执行 `write:false` 内存构建 | **通过**，输出与已提交 `main.js` 逐字节一致，均为 **307979 字节**；SHA-256：`b2a85fdd61df8d0a5fec54f78dd31c5b8b3323cd47713ba1d87da5109c37bb74`；运行时 external 仅 `obsidian`。未执行会覆盖文件的 `pnpm build`。 |
| `git diff --check HEAD^..HEAD` | **通过**。 |
| `git diff --check 9f5cfab..HEAD` | **未通过**：`docs/IMPLEMENTATION.md` 仍有 13 处行尾空白，属非阻塞格式问题。 |
| 不落盘的源码探针 | 使用内存打包后的真实 `AttachmentCleanup`、`LinkChecker`、`NoteSyncService` 等函数，外围文件系统/上传下载接口为模拟；复现下述 B1、B3。 |
| Obsidian 实际解析语义 | 只读读取本机 `/Users/matcha/Applications/Obsidian.app/Contents/Resources/obsidian.asar`，核对版本为 **1.15.1**；在独立 JS 上下文运行其原始 `worker.js` 元数据解析器，并提取原始 `getFirstLinkpathDest/getLinkpathDest` 方法，以内存文件索引验证路径解析。未加载或读写任何真实库；这是实际程序代码的离线验证。 |

## 逐条 B1～B5 复核结果

### B1 · P1 · 部分修复，仍有阻塞：合法转义/实体路径仍可绕过共享附件保护

**已修复并覆盖的原场景：**

- `src/attachment-links.ts:59` 递归提取链接文字内的图片；默认可替换扫描只返回内层，保护扫描同时保留内外目的地。`src/attachment-links.ts:121` 增加引用式定义扫描。
- `src/attachment-cleanup.ts:30` 结合 `resolvedLinks`、磁盘与未保存编辑器文本；不完整扫描会拒绝删除，并在删除前检查视图变化。`src/link-checker.ts:59` 同样使用保护扫描，不完整时不发布确定孤儿清单。
- `tests/review-regressions.test.ts:21`、`:33`、`:43`、`:55`、`:60`、`:70` 覆盖原报告简单嵌套/完整引用式图片及折叠、简写形式，包含排除笔记、未保存视图、trash/permanent、暂存回滚、元数据和异步编辑保护；`tests/link-checker.test.ts` 增加相关孤儿判断测试。原报告中的两个直接复现场景现在有对应覆盖，Hermes 提供的简单嵌套实测与代码相容。

**剩余阻塞定位：**`src/attachment-links.ts:28`、`:80`、`:125`、`:133`；错误删除判定 `src/attachment-cleanup.ts:38`、`:44`、`:72`；孤儿判断 `src/link-checker.ts:63`、`:138`。

`unescape()` 只处理少数反斜杠转义，没有处理合法的 `\.` 等 ASCII 标点转义，也没有还原 Markdown destination 中的字符实体。保护扫描却把这些已经提取的目的地整体遮掉，返回 `complete=true`。随后本地解析器把残留反斜杠当路径分隔符，或把实体中的 `#` 当锚点起始，得到错误目标；同名兜底也不匹配，最终误认为没有引用。`resolvedLinks` 只能保护已经进入缓存的引用，不能兜住未保存的新引用。

**本轮复现：**另一篇 B 笔记磁盘仍是无引用旧正文，稳定的未保存编辑器文本分别为：

```markdown
[![pic](assets/pic\.png)](https://example.com)
```

```markdown
[![pic](assets/pic&#46;png)](https://example.com)
```

本机 Obsidian 原始解析器对两者均给出目标 **`assets/pic.png`**。插件保护扫描却保留未还原的路径并返回 `complete=true`。在源文件 MD5 相符、候选携带 `verification='verified'`、视图保持不变且永久删除已确认时，真实 `AttachmentCleanup.flush()` 对两种文本均调用了模拟 `vault.delete()`，**失败列表为空**。普通 `assets/pic.png` 对照组则正确保留并报告 `CLEANUP_RETAINED`。这条错误引用判定也供 trash 和暂存回滚共用。

孤儿路径也未完全关闭：对 `![pic](https://b-125.cos.ap-guangzhou.myqcloud.com/assets/pic&#46;png)`，真实 `LinkChecker` 得到 key **`assets/pic&`**、`scanComplete=true`；完整列举 `assets/pic.png` 后，仍将该被引用对象放入 **`orphans.state='complete'`** 清单。

**回归缺口与关闭条件：**现有测试的转义路径只覆盖空格和括号，缺少 `\.`、字符实体以及未保存编辑器与元数据滞后的组合。需要按 Obsidian/Markdown 语义规范化目的地；不能可靠解释时必须标记不完整并保留。增加这些形式在删除、回滚和孤儿判断中的回归，不能只让同名兜底猜测目标。

### B2 · P1 · 已修复，可关闭

- **代码：**`src/main.ts:518` 的刷新入口进入与同步服务相同的 `NoteTransaction.withLock()`，使用权威快照及 destination 的精确偏移替换；`src/main.ts:535` 仅在事务提交成功后提示完成。`src/note-transaction.ts:29` 保留磁盘基线，`:43` 检查磁盘冲突，`:45` 检查编辑器冲突；无编辑器时用 `vault.process()` 检查当前正文，保存后再次确认落盘。
- **测试：**`tests/review-regressions.test.ts:93` 覆盖签名等待时磁盘、编辑器、打开编辑器时的磁盘变化；同组还覆盖未保存快照、代码/注释、重复 URL、标题/文字同 URL、嵌套图片、共享锁、实际 `NoteSyncService` 上传交错，以及保存失败不报告完成。
- **判断：**原报告的异步期间用户追加正文被覆盖，以及与批量入口交错的直接缺陷已经修复。现有测试确实调用插件刷新方法和共享事务，并非仅验证替身结果。本轮未发现该修复新增的阻塞问题。

### B3 · P2 · 部分修复并引入回归，仍有阻塞：下载图片使用了无法解析的编码 wiki 链接

**原问题修复情况：**`src/attachment-links.ts:167` 对非图片 Markdown destination 编码；`src/note-sync-service.ts:104` 使用新建文件的完整库内路径。原来的 PDF 空格目录、不平衡括号样例得到修复：本轮以实际 Obsidian 解析器验证 `[resource](My%20attachments/report%29final.pdf)`，可解析到 `My attachments/report)final.pdf`。

**阻塞定位：**`src/attachment-links.ts:170`、`:174`；调用点 `src/note-sync-service.ts:104`；回归断言缺口 `tests/review-regressions.test.ts:148`、`:150`。

图片分支也调用了同一个百分号编码函数，然后输出 `![[...]]`。Obsidian 的 wiki 路径与 Markdown destination 处理规则不同：实际 wiki 解析器保留 `%20`、中文编码等字面内容，实际元数据解析方法也不会再为 wiki 路径执行 `decodeURIComponent()`。因此下载后虽然创建了文件并报告成功，正文中的图片已经断链。含空格的常见附件目录或中文文件名即可触发。

**本轮完整下载→提交→实际 Obsidian 解析探针：**下载数据和 Vault I/O 使用模拟，下载/事务/链接生成代码使用当前真实源码；最后将已提交正文交给本机 Obsidian 原始解析器与原始解析方法。

| 创建的实际路径 | 当前提交的正文 | Obsidian 提取的目标 | 解析结果 |
| --- | --- | --- | --- |
| `My attachments/pic.png` | `![[My%20attachments/pic.png]]` | `My%20attachments/pic.png` | `null` |
| `My attachments/图.png` | `![[My%20attachments/%E5%9B%BE.png]]` | `My%20attachments/%E5%9B%BE.png` | `null` |

两次真实 `NoteSyncService.run(..., { direction: 'download' })` 均返回 **`downloadedCount=1`、`failedCount=0`**，原 COS 链接已被替换。未编码的 `![[My attachments/图.png]]` 对照文本，其元数据目标为正确的原始路径。

**为什么 681 测试没有发现：**新增 PNG/PDF 测试在 `tests/review-regressions.test.ts:148` 用插件自己的 `extractAttachmentLinks()` 重新提取，再在 `:150` 用插件自己的 `resolveLocalAttachment()` 解析；后者对所有路径都执行 `decodeURIComponent()`。这证明了插件内部的往返一致性，却没有验证 Obsidian 是否能显示该附件。

**关闭条件：**分别按 wiki 与 Markdown 链接语义生成目标，或使用适当的 Obsidian 链接生成能力；对不能安全表达的文件名须在创建文件前处理。补充经过实际 Obsidian 解析或忠实解析边界的 PNG/PDF 回归，至少覆盖空格目录、中文、字面百分号及同名路径。`#` 等保留字符也不能只靠插件自身解码断言证明兼容。

### B4 · P2 · 代码修复通过，移动端发布验收仍阻塞

- **代码：**`src/image-pipeline.ts:6` 集中定义 16,000,000 源像素、64 MiB 单画布、128 MiB 估算总量预算；`:7`、`:98` 使用模块级信号量，覆盖跨实例准备、解码、画布、编码和释放；`:111` 尽可能在解码前读取 PNG/JPEG/WebP/BMP/AVIF 尺寸头，`:115` 在画布创建前复查，`:144` 超预算整体回退并提示，`:147` 释放画布和解码资源。
- **测试：**`tests/image-pipeline.test.ts:84` 验证三个实例资源峰值为 1；`:95` 覆盖原报告 12000×10000 压缩/水印及缩小场景、4000×4000 内存估算超限；`:105` 验证五类尺寸头能在解码前拒绝；`:120` 覆盖失败释放槽和排队取消。这些测试已随本轮 681 项通过。
- **判断：**原报告“12000×10000 仍申请等尺寸画布”和“三任务同时解码”的源码缺陷已经修复，不继续将它们列为现存代码问题。
- **剩余阻塞定位：**`docs/DESIGN.md:373`、`:510` 明确要求移动端真机验收作为发布条件；`docs/IMPLEMENTATION.md:22`、`:74` 仍明确记载 iOS/Android 的大图回退、内存峰值等未实测。`manifest.json:10` 仍声明 `isDesktopOnly=false`。用户此次提供的是 Mac 复测，不能据此关闭原报告已经列明的移动端发布门槛。
- **关闭条件：**补齐设计要求的移动端大图回退、并发内存峰值、资源释放及交互验收证据，或者由项目明确调整并落实本次发布的平台范围。本报告不自行降低既定验收条件。B4 计为 **1 项发布验收阻塞**，不重复计算已修复的两个代码缺陷。

### B5 · P2 · 已修复，可关闭

- **代码：**`src/settings.ts:253` 在加密模式暂存备份 ID/Key，点击“保存备份账号”才一起提交；`src/main.ts:165` 新增插件入口；`src/credential-vault.ts:104` 的 `updateBackupCredentials()` 在 `SettingsStore.transact()` 内验证主密码、加密并持久化，成功后才锁定旧会话。插件随后统一切换设置、清除旧上传器；两项清空可原子恢复主账号复用，半对输入被拒绝。
- **测试：**`tests/review-regressions.test.ts:156` 通过真实设置页回调→插件→凭据服务→设置存储，覆盖加密复用模式新增、持久化等待期间旧状态保持、重启解锁主备凭据、替换、清空，以及错误密码、加密失败、写入失败和取消。覆盖原报告中的组合死锁，也验证失败不破坏旧会话和配置。
- **判断：**不再需要先关闭加密或落盘明文才能新增独立备份账号。原阻塞已消除；本轮未发现该修复新增的阻塞问题。

## 新发现

1. **B1 的合法目的地规范化遗漏**为本轮新确认的边界：不仅漏保护共享附件，还能对字符实体形式的 COS URL 发布错误的确定孤儿清单。归入仍未完整关闭的 B1，不另增加编号或重复计数。
2. **B3 的 wiki 百分号编码**是本轮修复引入的图片下载回归，普通空格目录或中文文件名即可触发。归入仍未关闭的 B3。

除上述两项外，本轮未发现需要新增编号的阻塞问题。当前统计为 **2 项代码阻塞 + 1 项既定发布验收阻塞 = 3 项**。

## 非阻塞建议

1. **刷新结果文案应反映部分失败。**`src/main.ts:533` 逐图捕获签名失败，但只要其它替换提交成功，`:535` 仍提示“所有图片链接有效期已刷新”。建议按成功/失败数量提示，避免已有失败 Notice 与最终“所有”矛盾。这不影响 B2 的编辑保护结论。
2. **固定微任务轮数不宜成为异步完成条件。**`tests/helpers/env.ts` 将 `flushPromises()` 增加到 30 轮，能满足当前实现，但会依赖内部 await 层数。建议逐步以可等待的操作完成信号或条件断言替代；本轮 B2/B5 的 deferred 测试已更明确地控制关键时序。
3. **继续区分自动化、离线程序验证与真机验收。**本轮读取实际 Obsidian 解析器补上了一个替身遗漏，仍没有覆盖真实编辑器保存、系统回收站或移动端内存。Hermes 新的 B1～B5 复测证据应按场景记录，避免将简单嵌套图片的成功扩大为所有 Markdown 语法已安全。
4. **保持文档和验证口径一致。**README 仍有“待 Hermes 填写”的旧状态，完整基线 diff 仍有 13 处行尾空白；应区分“最新修复提交 diff 检查通过”与“整个分支 diff 检查通过”。原报告中未校验源文件保留策略与需求描述不一致、删除候选的校验证明类型可选等建议仍可后续收紧。
