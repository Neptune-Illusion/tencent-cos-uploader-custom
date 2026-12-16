# 阶段 1–3 实施记录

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
