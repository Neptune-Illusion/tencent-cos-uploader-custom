# Tencent Cloud COS Uploader (Custom)

自用增强版 **1.2.0**，基于 [obsidian-link/tencent-cos-uploader](https://github.com/obsidian-link/tencent-cos-uploader)（MIT）。独立插件 id：`tencent-cos-uploader-custom`，最低 Obsidian **1.6.6**，保留桌面与移动端运行兼容性（`isDesktopOnly=false`）。已在 **macOS Obsidian 1.15.1 真实测试库**完成已记录的上传校验、去重、图片处理、加密、批量与取消、链接体检和删除保护实测，结果见 [实施记录](docs/IMPLEMENTATION.md)。本次发布验收仅限该 Mac 测试库；**iOS/Android 真机范围外、未验证**，不作为本次发布门槛。

## 安装与迁移

1. 使用 Hermes 构建的 `main.js`、`manifest.json`（如有 `styles.css` 一并复制），放入库配置目录的 `plugins/tencent-cos-uploader-custom/`，再在第三方插件设置启用。本仓库的自定义版不通过上游社区插件自动更新发布。
2. 填写 Secret Id、Secret Key、Bucket（含 APPID，如 `my-vault-1250000000`）、Region 和可选 prefix。
3. 迁移前备份库与设置。可将旧插件的 `data.json` 复制到新目录；保留旧字段并为新增设置填默认值。避免与上游插件同时自动上传。插件不会自动覆盖上游目录或批量改写历史 COS 链接。

配置目录通常为 `.obsidian`，以当前库的实际配置目录为准。自定义域名必须填写完整 `http/https` origin，例如 `https://my-vault-1250000000.cos.ap-guangzhou.myqcloud.com`，不能填写 `https://cos.ap-guangzhou.myqcloud.com` 服务端点，也不能带路径、query、fragment 或账号信息。旧配置缺协议时请补齐；使用 CDN 时需明确开启“允许自定义 CDN 域名”。无效设置在保存时拒绝，运行时使用默认桶域名并提示。

## 功能与操作范围

- 粘贴/拖拽自动上传，`manualUploadMode` 可关闭自动触发；右键笔记可上传本地图片与已启用的白名单附件，也保留外链图片转存能力。
- 新增**上传当前笔记图片到 COS**：只处理触发时的活动 Markdown 笔记、只上传本地图片。支持带子目录、中文、括号、空格、别名与宽度的 wiki/Markdown 链接，也支持指向真实图片的普通链接。跳过 PDF、音视频、压缩包、笔记、外部 URL 与已有 COS 链接；`![[doc.pdf]]` 仍不是图片。
- 两方向批量同步提供只读预演、仅预演选项、1–8 并发、进度、取消、可复制失败报告。篇内依次处理并一次提交，失败引用保留原文；重跑可自然重试。上传批量跳过 `-backup.md`。
- 默认上传后校验长度与 MD5；缺少可靠 ETag 时按预算回读。下载在校验后才创建本地附件。跨会话 MD5 索引复用已有对象，命中仍在线校验；私有链接复用时重新签名。
- 可选主备双桶、压缩/WebP/尺寸限制/文字水印，处理后的同一份字节用于命名、主备上传、去重及校验。
- 可选上传后清理本地附件：关闭、回收站、永久删除。只有已校验、已成功改链落盘、原文件未变且全库无剩余本地引用才删除；Markdown 永不删除。关闭上传校验后的未校验新上传源文件保留。永久模式需确认不可恢复；提交/校验失败保留原文与源文件。
- 上传排除支持目录前缀/通配与标签，作用于自动、右键、选区、当前图片与批量上传。下载、体检和删除前的全库引用保护仍扫描被排除笔记。

## 命令

| 命令 id | 命令名 | 范围 |
| --- | --- | --- |
| `upload-current-note-images-to-cos` | 上传当前笔记图片到 COS | 仅当前活动 Markdown、本地真实图片；无活动笔记/非 Markdown/被排除时提示并退出 |
| `check-cos-links` | 检查 COS 链接（体检） | 全库 Markdown 原 URL 只读检查，可选孤儿对象报告 |
| `sync-all-vault-attachments-to-cos` | 批量同步库内附件到 COS | 全库符合上传范围的笔记，预演后执行 |
| `download-all-cos-attachments-to-vault` | 批量下载 COS 附件到本地 | 当前主桶/合法自定义域名链接，预演后执行，不删除云对象 |

右键单篇处理图片与启用白名单附件；“当前笔记图片”命令只处理图片。选中链接上传使用相同解析、校验、排除、笔记事务和删除保护。

## COS 链接体检（只读）

体检扫描全部 Markdown，包括被上传规则排除的笔记和 `-backup.md`，使用打开编辑器的当前文本。只纳入当前主桶的默认域名与通过校验的自定义域名；其他桶与任意外链忽略。代码块、行内代码和 HTML 注释内的示例不计入。

分别统计总引用数、唯一完整 URL 数、唯一对象数。对笔记中的**原 URL**发起 HEAD，失败时回退同一个 URL 的 GET（使用 Range 减少传输）；不重签已过期链接，也不附加 COS Authorization。GET 200 记成功，206 单列为“范围可达”，不会混入严格 200。并发沿用 `batchConcurrency`。取消停止后续请求，等待在途请求返回；`requestUrl` 无法保证物理中断，服务端忽略 Range 时仍可能缓冲完整响应。

主检查完成后可选择“仅查看链接报告”或“检测孤儿对象”。普通 URL 检查不要求解锁密钥；孤儿检测需要凭据、按当前 bucket+prefix 完整分页 ListObjects，再减去全库引用 key。不可达的链接仍算引用，目录占位排除。报告列出孤儿 key、大小、总数与总字节；**不会删除 COS 对象**。

缺少 ListBucket/ListObjects 权限（HTTP 403）会明确提示，主链接报告仍保留。取消、Markdown 读取失败、疑似当前域名链接解析失败、分页异常或引用快照变化时不发布确定的孤儿总量/部分清单。体检不依赖去重缓存，也不写笔记、创建附件、改设置或操作删除。失败报告包含笔记路径:行号、链接和状态/原因；复制时去除签名 query，可在只读文本框手动复制。

## 设置

| 分组/字段 | 默认值与说明 |
| --- | --- |
| `verifyAfterUpload`、`dedupeByHash` | 均为 `true`。关闭去重恢复实际上传；索引重建只分页读取对象，不上传/删除 |
| `batchConcurrency` | `3`，范围 1–8，批量与体检共用配置；批量实际网络请求也受该上限约束 |
| `excludedFolders` | 空；每行一个规则。`Archive` 匹配 `Archive/...`，不匹配 `Archives/...`；支持 `Templates/*`、`**/draft` 等路径段通配 |
| `excludedTags` | 空；逗号或换行分隔，可带 `#`，大小写不敏感，`project` 同时匹配 `project/foo`；读取 frontmatter 与正文标签 |
| `deleteLocalAfterUpload`、`deleteMode` | `false`、`trash`；总开关关闭时不删除；`permanent` 不可恢复，仍执行完整删除保护 |
| `enableBackupBucket` | `false`；启用后配置 `backupBucket/backupRegion/backupPrefix/backupCustomDomain` |
| `backupSecretId/backupSecretKey` | 空则复用主凭据；独立凭据必须同时填写。备份 key 为备份 prefix + 主桶相对 key，不包含主 prefix |
| `backupFailurePolicy` | `warn`：主链接可提交并报告备份警告，本地按策略清理；`abort`：保留原文/源文件，重跑复用主对象补备份。warn 后已远程化的引用需按失败 key 单独补备份 |
| `compressImages`、`imageQuality` | `false`、`85`（1–100）；质量影响 JPEG/WebP，PNG 不以质量值伪压缩 |
| `convertToWebp`、`maxImageWidth/maxImageHeight` | `false`、`0/0`（不限）；等比缩小不放大，实际扩展名/MIME 随输出更新 |
| `watermarkEnabled/Text/Opacity/Position` | `false`、空、`0.35`、`bottom-right`；位置可选四角，透明度 0–1 |
| `allowCustomCdnDomain` | `false`；明确允许后才能使用其他 CDN origin。输出链接可用 CDN，带 Authorization 的对象请求始终使用规范 HTTPS 桶域名 |
| `encryptSecretKey` | `false`；开启后主备 SecretKey 使用 PBKDF2 + AES-GCM 密文保存，主密码与解锁密钥仅驻留会话。Secret Id 不加密；默认关闭时 SecretKey 明文存在 `data.json` |

保留原设置：主桶/地域/prefix、公有读开关、私有签名有效期、手动上传模式、多格式白名单、命名模板。新功能复用这些设置，无需第二套当前图片配置。图片处理适用于 PNG/JPEG/WebP/BMP/AVIF；GIF/SVG/TIFF 原样传输，解码/编码失败回退原图并提示。

命名模板保留旧变量 `{year}`、`{month}`/`{mon}`、`{day}`、`{timestamp}`、`{notename}`、`{counter}`、`{random}`、`{filename}`、`{basename}`、`{ext}`，新增 `{folder}`、`{vault}`、`{hash}`、`{hash8}`。counter 只在主桶实际新 PUT 时递增；key 净化并编码，冲突时禁止覆盖旧对象。已有合法链接不会因升级自动重命名。

## 权限与凭据

| 操作 | 所需能力 |
| --- | --- |
| 上传、上传后校验、在线去重复用 | 目标主桶对象的 PutObject 和 GetObject（包括 HEAD/GET）；备份桶启用时也需相应对象读写权限 |
| 发现旧对象/重建去重索引 | 当前 bucket+prefix 的 ListBucket/ListObjects；缺少权限时仅覆盖已知索引并提示，不能保证发现所有旧对象 |
| COS → 本地下载 | 当前主桶对象的 GetObject |
| 普通链接体检 | 原 URL 当前可达（公有读/有效签名/CDN），不需要插件签名或解锁 |
| 可选孤儿检测、设置中的“权限与连接检查” | 当前 bucket+prefix 的 ListBucket/ListObjects；仅列举不代表 PutObject/GetObject 已验证 |

插件不会无确认地删除 COS 对象。删除图片链接或包含图床链接的笔记时，会提示是否同时删除 COS 图片；仍被其他笔记引用的对象会保留。需要为实际使用的桶与前缀授予 DeleteObject 权限。设置中的“测试链接”仅预览格式、不发网络请求；“权限与连接检查”只读列举，不创建临时测试对象。私有链接有有效期，体检失败可用右键的显式有效期刷新功能另行处理，体检本身不改链。

## 开发与验收

在已有依赖环境执行：

```sh
pnpm test
pnpm exec tsc --noEmit --skipLibCheck
pnpm exec eslint src tests
```

`pnpm build` 会生成/覆盖 `main.js`，由 Hermes 在交付阶段运行并部署到独立测试库。实现阶段不手改构建产物、不安装新依赖、不访问真实库或 COS。已记录的 Mac 测试库实测与自动化覆盖范围见 [IMPLEMENTATION.md](docs/IMPLEMENTATION.md)；多页/403 等部分异常路径只有模拟覆盖，最低 Obsidian 版本、真实大库规模仍未验证。本轮 B1/B3 新增边界已补自动化回归与本机 Obsidian 原始解析器离线验证，尚未重新部署到真实库复测；离线验证不等于编辑器与文件系统验收。iOS/Android 真机验收属于本次范围外，不影响既有全局限流/内存预算实现。

## English

Custom fork v1.2.0 for Obsidian 1.6.6+, desktop and mobile. It adds verified transfers, persistent MD5 deduplication, cancellable batch previews/reports, exclusions, backup uploads, image processing and encrypted SecretKey storage. `upload-current-note-images-to-cos` handles only local images in the active Markdown note. `check-cos-links` checks original vault URLs without changing notes or cloud objects, with optional fully paginated orphan reporting. Separate plugin ID: `tencent-cos-uploader-custom`. Release acceptance is limited to the real macOS Obsidian test vault; iOS/Android devices are out of scope and unverified. Acceptance and deployment are tracked in [IMPLEMENTATION.md](docs/IMPLEMENTATION.md).

## 许可

[MIT](LICENSE)，保留上游作者与许可证。
