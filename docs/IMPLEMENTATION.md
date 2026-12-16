# 阶段 4–5 实施记录（当前）

本轮阶段编号沿用当前工单：阶段 4 为 FR-02；阶段 5 为 FR-09 与 FR-08。`DESIGN.md` 第 6 节表格的原编号不同，以本轮明确的 FR 范围为准。阶段 1–3 已由 Hermes 安装正式 `spark-md5`、更新 lockfile，确认原有 372 个测试和 build 通过；下方阶段 1–3 的检查记录保留为历史，不代表当前验证状态。

## FR → 文件与测试

| 覆盖 | 实现文件 | 测试 |
| --- | --- | --- |
| FR-02 跨会话索引、分页 XML、权限降级、TTL/重建、在途合并、候选在线验证 | `src/dedupe-index.ts`、`src/cos-client.ts`、`src/uploader.ts`、`src/main.ts` | `tests/dedupe-index.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts` |
| FR-02 counter、对象/引用/唯一资源统计 | `src/uploader.ts`、`src/transfer-statistics.ts`、`src/types.ts`、`src/main.ts` | `tests/uploader.test.ts`、`tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts`、原有 sync/lifecycle 回归 |
| FR-09 尺寸限制、JPEG/WebP 质量、WebP 转换、文字水印、原图回退 | `src/image-pipeline.ts`、`src/uploader.ts`、`src/types.ts` | `tests/image-pipeline.test.ts`、`tests/uploader-pipeline.test.ts` |
| FR-08 主备同字节上传、独立配置/凭据/去重/校验、warn/abort、主命中补备份 | `src/uploader.ts`、`src/main.ts` | `tests/uploader-pipeline.test.ts`、`tests/plugin-integrity.test.ts` |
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
| FR-10 主/独立备份密钥加密，会话解锁、锁定、修改/清除密码、密文更新 | `src/secret-crypto.ts`、`src/credential-vault.ts`（另导出 `SecretStore` 别名）、`src/modal.ts`、`src/settings.ts`、`src/main.ts` | `tests/credential-vault.test.ts`、`tests/settings-store.test.ts`、`tests/modal.test.ts`、`tests/settings.test.ts`、`tests/plugin-lifecycle.test.ts` |
| FR-10 origin 校验、运行时回落、CDN 显式授权、无网络预览、配置 URL 身份识别 | `src/domain-policy.ts`、`src/settings.ts`、`src/uploader.ts` | `tests/domain-policy.test.ts`、`tests/settings.test.ts`、`tests/uploader.test.ts` |
| FR-05 folder/vault/hash/hash8、旧变量、路径净化、UTF-8 key 上限、Markdown 编码/alt 转义、冲突禁止覆盖 | `src/naming.ts`、`src/uploader.ts`、`src/attachment-links.ts`、`src/utils.ts` | `tests/naming.test.ts`、`tests/domain-policy.test.ts`、`tests/uploader.test.ts`、`tests/attachment-links.test.ts` |
| 浏览器增量 MD5、取消检查、ETag 和摘要转换 | `src/hash.ts`、`src/spark-md5.d.ts`、`package.json`、`pnpm-lock.yaml` | `tests/hash.test.ts` |
| 方法签名、规范桶域名传输、响应头归一化、分项列举权限、错误脱敏 | `src/cos-client.ts`、`src/uploader.ts` | `tests/cos-client.test.ts`、`tests/uploader.test.ts` |
| FR-01 上传 HEAD/必要完整 GET、下载长度/摘要验证、结构化成功结果、失败不改链/删本地 | `src/object-verifier.ts`、`src/uploader.ts`、`src/types.ts`、`src/main.ts` | `tests/object-verifier.test.ts`、`tests/uploader.test.ts`、`tests/plugin-integrity.test.ts`、`tests/plugin-sync.test.ts` |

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
