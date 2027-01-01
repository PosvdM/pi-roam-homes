# Homes 服务与备份

Homes 服务（`services/homes/server.mjs`）是 Pi Roam Homes 的常驻同步服务，在受控主机上用明文 SQLite 保存多台设备的对话归档与信件，通过 HTTP 与 WebSocket 向各设备的 Chronicle 和 Courier 插件同步数据。独立备份脚本（`services/homes/backup.mjs`）可按需把快照导出为可读 Markdown 并推送到个人 GitHub 私有仓库。

两个插件独立安装与授权，默认关闭。不使用 Homes 服务时，插件可继续使用 [配置与恢复](configuration.md) 中的 GitHub 密文分块或本地目录模式。

## 架构与模式分工

- **Homes 服务（`services/homes/server.mjs`）**：单进程常驻服务，在数据目录的 `homes-server.sqlite` 中维护设备令牌哈希、持久递增序号 `seq`、事件位置标识（`anchor`）、更新流与禁录记录。仅监听本机回环地址 `127.0.0.1`，对外 TLS 终止由外部反向代理完成。
- **插件客户端（`packages/core/hub.ts`）**：Chronicle 与 Courier 各自在插件设备目录下读取 `homes.json`，在本地 `homes.sqlite` 维护缓存、离线队列、同步游标、水位记录与授权元数据。同一设备的令牌可供两个插件复用，两插件的本地缓存与授权相互独立。
- **可读 Markdown 备份（`services/homes/backup.mjs`）**：部署在服务端主机上的独立定时导出脚本，初始关闭，不属于插件自动功能。通过 `readSnapshot(dir)` 同步只读读取一致快照，过滤已禁录会话的归档页，不导出设备令牌或在线状态。

模式由本地配置决定：插件设备目录存在 `homes.json` 时只使用 Homes 模式，配置非法、凭据错配或断线时不会回退到旧模式；不存在 `homes.json` 时才读取 `device.json` 走 0.1.1 的 GitHub 密文分块或本地目录模式。升级插件不会默认切换模式，也不会自动迁移旧数据、凭据或授权。

## 运行环境与命令

运行 Homes 服务和备份脚本需要 Node.js 26.15.1 或更高版本。除 Node.js 内置模块与 `ws`（`8.23.2`）外，`services/homes/` 还引用仓库内的 `packages/core/homes.ts` 和 `packages/core/device.ts`，后者依赖 `packages/core/remote.ts`。

### 获取服务代码

两个 npm 插件包不含服务端。在服务器上取得本仓库中与插件版本对应的提交，在仓库根目录运行 `npm ci --omit=dev --ignore-scripts`，只会安装 `ws`。部署时须保留仓库目录结构，不能只复制 `services/homes/`。以下命令都在仓库根目录运行。

### 服务与设备管理 CLI

以下示例使用虚构路径 `/var/lib/pi-homes` 与虚构设备名 `desk`、`laptop`，请替换为实际值。

```sh
# 启动常驻服务（仅绑定 127.0.0.1，默认端口 8787）
node services/homes/server.mjs serve /var/lib/pi-homes 8787

# 注册设备并将 32 字节随机 base64url 令牌写入新建的 0600 文件
node services/homes/server.mjs add /var/lib/pi-homes desk /private/path/desk.token

# 撤销设备令牌（立即禁止后续认证）
node services/homes/server.mjs revoke /var/lib/pi-homes laptop
```

- 设备名须符合 `packages/core/device.ts` 的规则：1 至 40 位小写字母、数字、短横线或下划线，且以字母或数字开头（`/^[a-z0-9][a-z0-9_-]{0,39}$/`）。
- `add` 先以独占方式新建 `0600` 目标文件再登记设备；任一步失败会撤销登记并删除目标文件。令牌只在此时写入文件，数据库中只保存其哈希值。
- 已登记且未撤销的设备不能直接再次 `add`，更换令牌前须先执行 `revoke`。
- **不建议重用旧设备名**：撤销后该设备的历史记录与禁录标记仍保留在库中；若用同一设备名重新登记，新令牌将继承该身份的旧信件与禁录记录。除同一台设备轮换令牌外，更换设备或接入新设备请使用新的设备名。

### 模块导出接口

`services/homes/server.mjs` 同时导出以下接口供测试或受控集成使用：

- `startHomes({ dir, port: 0 }) -> Promise<{ url: string, close(): Promise<void> }>`：在回环地址启动服务，返回的 `url` 为不含尾斜杠的 `http://127.0.0.1:<端口>`。
- `registerDevice(dir, device): string`：同步注册设备并返回令牌，可在服务运行时调用。
- `revokeDevice(dir, device): void`：同步撤销设备令牌，可在服务运行时调用。
- `readSnapshot(dir): BackupSnapshot`：同步只读读取一致快照。保留 `forget` 标记并排除已禁录会话的归档页，保留已撤销设备的历史记录，不含设备令牌。

## 安全部署方案

Homes 服务以明文保存对话与信件，部署和运维须落实以下边界：

### 仅回环监听与反向代理

- 服务进程只监听 `127.0.0.1`，不直接绑定公网或局域网网卡。
- 使用受控的反向代理（如 Nginx、Caddy 或同级组件）在前端终止 TLS，对外提供无路径的 `HTTPS` 与 `WSS` 地址（例如 `https://homes.example.com`）。
- 反向代理上线前须强制配置支持 `/v1/watch` 的 WebSocket 升级转发，保留 `Authorization` 请求头、**双向透传** `X-Homes-Checkpoint` 请求头与响应头，并透传服务端的 `X-Homes-Protocol` 响应头；放行至少 `512 KiB` 的 JSON 请求体，且不对同步接口返回 HTTP 重定向（客户端禁止跟随重定向）。
- 服务端拒绝所有携带 `Origin` 请求头的 HTTP 与 WebSocket 请求（`403`）；反向代理不要改写或注入 `Origin` 头。

### 最小权限与文件保护

- 为 Homes 服务创建独立的低权限系统账户，只授予其对数据目录（如 `/var/lib/pi-homes`）的读写权限。服务会自动以 `0700` 创建数据目录，并以 `0600` 创建 `homes-server.sqlite`（SQLite 生成的 WAL 文件沿用该权限）。
- 令牌文件须保持 `0600`（仅属主可读）。通过可信渠道把令牌文件复制到客户端设备并完成 `setup.mjs homes` 后，立即删除中转副本。
- 令牌与其他凭据不得写入 URL、查询参数、进程日志、Git 仓库或备份文件。
- 设备丢失、报废或疑似令牌泄漏时，立即在服务端执行 `node services/homes/server.mjs revoke DIR DEVICE`。服务端同时在每秒定时检查中主动断开已撤销设备的 WebSocket 连接。

### 升级不切换模式且不自动授权

- 从 0.1.1 或 0.2.0 升级两个插件时，已有 `device.json` 实例继续以旧模式运行，不会自动接入 Homes 服务，也不会自动迁移历史密文、凭据或会话授权；已有 `homes.json` 实例保持原连接与配置不变，不自动授予新权限。
- 切换到 Homes 服务需由实例所有者手动在客户端执行 `setup.mjs homes` 配置，并在插件全局设置页重新核对并确认授权。

## 同步协议与数据限制

公共类型与路径常量定义在 `packages/core/homes.ts` 的 `homesPaths`。

### 认证、水位与协议头

- 所有 HTTP `GET` 与 `POST` 请求须携带 `Authorization: Bearer <令牌>`。
- WebSocket 连接 `/v1/watch` 建立后，客户端须在 5 秒内发送首帧 JSON `{"channel":"chronicle"|"courier","token":"<令牌>"}`，令牌不放在 URL 中。服务端每 30 秒通过 ping/pong 检测连接活性。
- `POST` 请求体只允许 `key` 和 `data` 两个字段；携带额外字段（如 `device`、`seq`、`from`、`author` 等）直接拒绝（`400`）。服务端严格从认证令牌解析设备身份。
- **持久水位证明（`anchor`）与 `X-Homes-Checkpoint`**：
  - 服务端为每个已提交事件生成一个随机 16 字节小写十六进制（32 位 hex）的持久位置标识（包括已被禁录抹去正文的行）。
  - `Receipt` 与 `Changes` 均返回 `anchor: string`：`Receipt.anchor` 为该次提交原事件的位置标识；`Changes.anchor` 为本次 `through` 对应的位置标识（即使该位置属于另一频道或已抹去正文，`through = 0` 时为空字符串 `""`）。响应不含其他设备的事件 ID 或明文。
  - 客户端持久化见过的最大水位 `seq + anchor`（含所有已送达的 `POST` 回执，允许水位大于已读游标）。在 `/v1/chronicle` 和 `/v1/courier` 的每次 `GET` 与 `POST` 请求中**一律必填**请求头 `X-Homes-Checkpoint`：有历史水位时传 `<seq>:<anchor>`，无历史水位（含首次请求、独立脚本）时必须显式传单字符 `0`（仅适用于 `GET ?after=0` 或无 `after` 的 `POST`，服务端据此跳过水位比对）。`/v1/devices` 与 `/v1/watch` 不带该头。
  - 已认证的两频道请求若缺少 `X-Homes-Checkpoint`（如被反向代理剥离），服务端在提交或读取前直接拒绝并返回 `428` JSON `{"error":"checkpoint_required"}`（未认证请求仍先返回 `401`）；携带格式错误的水位头，或 `GET` 中 `after` 大于携带的水位 `seq`（含传 `0` 但 `after > 0`），返回 `400`（`invalid`）。携带合法非零水位头时，服务端在读写同一事务内先于幂等、禁录和交接状态核对：若库中对应序号记录不存在或位置标识不符，以及 `after > last`，均返回 `409` JSON `{"error":"history_changed"}`，防止服务端还原旧快照后即使序号追平仍发生静默漏信或复活禁录。服务端不打开带历史记录但缺少位置标识的旧库。
  - 已认证的两频道请求若携带格式正确的 `X-Homes-Checkpoint`（含 `0`），服务端在**成功和错误响应（含 `409 history_changed`）中均原样回传该头**作为确认（`401` 认证失败与 `428` 缺头不要求回传）。客户端仅采信回传值与本次请求完全一致的响应；若响应漏回传或回传值不符，不得视为永久拒绝、不得推进游标、确认回执或触发/解除暂停，须提示检查反向代理并保留队列退避重试。
- **协议错误标识（`X-Homes-Protocol: 1`）**：
  - 服务端所有业务错误响应都携带响应头 `X-Homes-Protocol: 1` 及对应的 JSON 错误码：`400` 对应 `invalid`（含结构非法、额外字段与超限），`401` 对应 `unauthorized`，`403` 对应 `forbidden`，`409` 对应 `conflict`、`forgotten` 或 `history_changed`，`428` 对应 `checkpoint_required`。

### 端点与状态码

| 端点 | 方法 / 协议 | 行为 |
| --- | --- | --- |
| `/v1/devices` | `GET` | 返回已激活设备的 `DevicePresence[]`（`{ device, online, lastSeen }`），包含请求设备自身且将其排在首位；客户端核对首位设备名与本地配置一致，防止令牌错配。`online` 仅在设备存在已认证的 `/v1/watch` 连接时为 `true`，HTTP 轮询只更新 `lastSeen`。 |
| `/v1/chronicle` | `POST` | 提交单条 `Submission<"chronicle">`（仅含 `key`、`data`）。返回 `200` 及 `Receipt`（`{ id, seq, anchor }`）。 |
| `/v1/chronicle?after=<seq>` | `GET` | 返回 `Changes<"chronicle">`（`{ items, through, anchor, more }`），列出 `seq > after` 且按 `seq` 递增的归档更新；单页最多 200 条或约 1 MiB。 |
| `/v1/courier` | `POST` | 提交单条 `Submission<"courier">`（仅含 `key`、`data`）。返回 `200` 及 `Receipt`（`{ id, seq, anchor }`）。 |
| `/v1/courier?after=<seq>` | `GET` | 返回 `Changes<"courier">`（`{ items, through, anchor, more }`），仅含当前设备为 `from` 或 `to` 的信件与回执；单页最多 200 条或约 1 MiB。 |
| `/v1/watch` | `WS` | 首帧认证通过后服务端立即推送 `Wake`（`{ channel }`）触发首次拉取；此后有变更时仅推送 `Wake`，客户端通过 HTTP 增量拉取。无推送时客户端每 30 秒定时拉取兜底。 |

提交与拉取遵循以下约定：

- **幂等与去重**：客户端 `key` 须满足 `/^[A-Za-z0-9_-]{1,64}$/`，服务端固定生成 `id` 为 `<device>/<key>`，按 `channel + device + key` 去重。首次提交与同键同内容的重试均返回 `200` 及原 `Receipt`；同键不同内容返回 `409`（`conflict`）。
- **`POST` 错误与代理错误区分**：
  - 仅当响应带 `X-Homes-Protocol: 1`、一致回传 `X-Homes-Checkpoint` 且 HTTP 状态码与 JSON 错误码匹配为 `400 invalid`、`403 forbidden`、`409 conflict` 或 `409 forgotten` 时，客户端才视为服务端永久拒绝：普通记录移出待发送队列并撤回本机未确认视图（`409 forgotten` 直接移除该页并不作错误提示，其余记入错误提示）。
  - **未确认禁录不出队**：若 `forget` 请求被拒绝，本机仍保持禁录生效且保留该条记录在队列中，后续同步自动重试。
  - **历史分叉持久暂停**：收到确证的 `409 history_changed`（含 `X-Homes-Protocol: 1` 且一致回传 `X-Homes-Checkpoint`）或服务端水位回退时，客户端**不清理待发送队列**，而是持久暂停自动收发并提示人工核对；重启实例、更换令牌或点击“立即同步”都不会自动解除暂停。
  - **代理层错误与水位头校验保护队列**：反向代理剥离水位头触发的 `428 checkpoint_required` 优先按临时代理错误处理，客户端保留待发送队列并退避重试（不触发持久暂停，也不解除已有暂停）；任何业务响应漏回传或错回传 `X-Homes-Checkpoint` 时同样不视为永久拒绝，不推进游标或解除暂停，提示检查代理并保留队列退避。反向代理返回的 `400`/`403`/`409`/`413`（如 HTML 页面、缺少 `X-Homes-Protocol: 1` 或 JSON 错误码不匹配），以及所有 `413` 响应，一律视为非应用错误，客户端保留待发送队列并退避重试。为保持交接步骤等消息的发送顺序，若代理按内容或体积拦截某一条普通记录，会暂时阻塞同一客户端队列中后续的普通项（禁录仍优先发送不受普通队列阻塞）；待代理放行后自动按序补发。
  - `401`（令牌无效或已撤销）保留待发送队列并报错；`429`（单令牌突发 1200 次、每秒恢复 50 次；单设备最多 16 个 WS 连接）与 `5xx` 保留队列并指数退避重试。
- **游标与可见范围**：两个频道共用同一持久递增的 `seq` 序列，单频道及权限过滤后的流都允许存在 `seq` 缺口。`through` 是客户端可安全推进的服务端游标，不得跳过尚未交付的更新。归档记录对组内已激活设备可见；信件与回执仅对信件的 `from` 和 `to` 可见。

### 载荷上限与业务校验

- **通用上限**：单个 `POST` 请求 JSON 体积上限为 `512 KiB`。
- **编年史（`chronicle`）**：
  - 每次 `page` 批量包含 1 至 64 条消息，单条原始消息不超过 `131072` 字符，单批序列化大小约 `256 KiB`；可选会话标题 `title` 由客户端限制为 1 至 200 字符或省略，服务端接受整理后 1 至 1000 字符。
  - 归档条目按 `device/session/conversation/entry` 定位与去重。
  - 禁录（`forget`）按 `device + session` 生效；已禁录的会话拒绝后续归档写入并返回 `409`（`{"error":"forgotten"}`），阻止历史复活。服务端会清除当前数据库中该会话的归档页正文并尝试截断 WAL。
- **信使（`courier`）**：
  - 字段长度沿用 `packages/courier/contract.ts`（正文 1 至 6000 字符、主题标题 1 至 80 字符、核对清单每项 1 至 512 字符、`key` 1 至 64 字符、`id` 1 至 110 字符）。
  - 固定信箱的普通信省略 `topic` 与 `title`；按任务分信时两者须同时存在，且 `topic` 格式为 `<发起设备名>/<随机 UUID>`。
  - 权限与地址校验：不能给自己发信（`400`）；收件地址未登记或已撤销、发件方不是原信双方、向未获邀的主题发信、或步骤中的 `to` 不是原信对方时返回 `403`；向已撤销设备发送 `received` 回执属于例外，允许提交。
  - 同一主题的续发仅允许已加入成员（最初发起设备，或此前被主题现有成员邀请过的收件设备）。
  - 回信与交接步骤（`step`）仅允许原信双方提交，不按标题匹配：`letter` 始终指向原信 `id`；`parent` 指向原信 `id`，其中 `release` 指向对应的 `ready`，`take` 与 `return` 指向对应的 `release`。交接状态以服务端先到为准，步骤顺序错误、`parent` 不匹配或重复步骤返回 `409`（`conflict`）。`received` 为收件插件收到来信后自动发送的设备回执。

## 可读 Markdown 私有备份

`services/homes/backup.mjs` 从 Homes 数据库读取快照、渲染可读 Markdown 并单向增量推送到个人 GitHub 私有仓库。该脚本属于服务端独立运维工具，默认关闭，**不由 Chronicle 或 Courier 插件自动触发**；须由运维方按需配置独立的系统定时任务（如 systemd timer 或 cron）调用：

```sh
node services/homes/backup.mjs /var/lib/pi-homes owner/homes-backup
```

### 备份安全与仓库要求

- **仅使用个人明文私有仓库**：备份为可读明文 Markdown，目标仓库必须是个人账号（`User`）名下的私有仓库，不能是公开仓库、组织仓库、fork、已归档或停用仓库，且须已有默认分支与初始提交。
- **GitHub CLI 认证**：脚本直接调用 `gh api --hostname github.com`（从绝对 `PATH` 目录定位 `gh`，不经 shell，负载经 stdin 传递）。请为运行备份任务的系统账户配置仅限必要范围的登录，并与插件令牌隔离。
- **非破坏式批量增量提交**：每个备份文件首行带 `<!-- pi-roam-homes-backup:v1 -->` 托管标记。脚本通过 Git Trees API 分批内联写入变化文件（超大文件仍通过单文件 Blob 接口上传）并做单次原子提交，禁止 `force` 推送，无变化不提交。若目标路径（包括根 `README.md`）已存在非本程序托管的文件，脚本会中止提交以免覆盖；首次使用专用空仓库初始化时，请勿保留与备份冲突的根 `README.md`（或先移除后再运行备份）。脚本仅清理 `YYYY/` 下因会话改名或禁录清除而失效的旧托管文件，不删除仓库原有的其他文件。
- **防回退与并发保护**：备份会在托管的根 `README.md` 记录快照最大序号与来源校验信息。推送前若发现当前数据库为空、最大序号低于远端已备份记录，或与远端历史分叉、来源不一致（如误指旧库、空库或异源数据库），脚本会拒绝覆盖和删除。若远端默认分支在备份期间被并发推进，非 `force` 引用更新也会失败。遇到并发推进时重新运行备份即可；遇到旧库、空库或分叉报错时，请先核对 Homes 数据目录是否指向最新数据库，若确实重建了新的 Homes 库，请保留原备份仓库历史并改用新的私有仓库。
- **导出过滤**：通过 `readSnapshot(dir)` 同步只读读取，排除已禁录会话的归档页，保留已撤销设备的历史记录，同一归档条目按 `device/session/conversation/entry` 去重；渲染时用围栏代码块包裹消息原文并对常见凭据模式做过滤，不包含设备令牌与在线状态。自动过滤不能保证拦截全部敏感信息。

### 目录结构与时间基准

所有备份路径与时间线统一使用**北京时间（`Asia/Shanghai`）**，由 `packages/core/homes.ts` 的 `archiveTime(at)` 按消息原始时间戳计算，不取服务器所在时区，也不取补传时间。

```text
README.md                                     # 总索引，按年汇总
2026/
  README.md                                   # 年索引，按月汇总对话和通信
  05/
    README.md                                 # 月索引，按日汇总对话和通信
    12/
      README.md                               # 日索引，按时间列出当日对话和通信，含前后日链接
      desk/
        0930-报表排查-a1b2c3.md               # 单设备单个会话当日归档
      laptop/
        1415-接口核对-d4e5f6.md
      letters/
        1020-报表联调-9f8e7d.md               # 按任务主题分日的信件归档
        inbox.md                              # 当日固定信箱普通信归档
```

- **对话归档**：路径为 `YYYY/MM/DD/<设备>/<HHmm>-<标题>-<短号>.md`。每个会话每天生成一份文件，跨日保留前一日与后一日互链。
- **信件归档**：按北京时间分日存放在 `YYYY/MM/DD/letters/` 下；主题信以 `<HHmm>-<主题>-<短号>.md` 按任务与日期分文件并保留跨日互链，固定信箱普通信汇总到当日 `inbox.md`。
- **各级索引**：根 `README.md` 及年、月、日 `README.md` 均由脚本托管生成并维护互链。

## 独立离线副本、恢复步骤与排除

### 独立离线副本

GitHub Markdown 备份面向人工阅读与文本留档，不能替代数据库备份。请在受控主机上另行维护 `homes-server.sqlite` 的独立离线副本：

- 使用 SQLite 一致性备份方式（如 `sqlite3 /var/lib/pi-homes/homes-server.sqlite ".backup '<目标文件>'"` 或等效在线备份 API）生成快照，加密后存放到独立于服务器与 GitHub 的离线介质。
- 定期校验离线副本的完整性与可解密性。

### 服务端恢复步骤与边界

恢复 Homes 服务端数据库时，须严格按以下顺序操作：

1. **先停入口与读写**：停止所有客户端设备的同步（关闭相关 Pi Roam 实例）、停止定时备份脚本，并关闭对外网络入口或反向代理。
2. **用相同账户在隔离副本验证**：使用运行 Homes 服务的同一系统账户，先把一致性副本还原到独立隔离目录，离线检查数据库可读性、`homes-server.sqlite` 权限（`0600`）与记录完整性，确认无误后再替换正式数据目录中的数据库（替换前先移走原库及残留的 `-wal`、`-shm` 文件并保留副本）。
3. **离线核对撤销、缺口与禁录**：在重新开放网络入口前，离线核对每台设备的撤销状态、更新缺口和禁录记录：
   - **旧令牌复活风险**：恢复旧快照后，快照时间点当时尚未撤销的旧设备令牌会重新有效。须在开放网络前对照撤销记录重新执行 `node services/homes/server.mjs revoke DIR DEVICE` 吊销已撤销设备。
   - **禁录与老快照风险**：在老快照之后执行的永久禁录，其对应消息在老快照中可能仍然存在，不能保证自动恢复这些禁录，须人工核对并在原设备或服务端状态确认后重新处理。
   - **不允许盲目清除客户端缓存**（`homes.sqlite`）：盲目清缓存可能导致本机已发送但未落入老快照的记录丢失或未确认禁录失效。
4. **开放服务与历史分叉处置**：核对完成后再启动服务和网络入口。若客户端因本地水位高于服务端最大 `seq` 或水位标识不符而触发 `history_changed` 持久暂停，须区分两种情形处理：
   - **能恢复匹配水位的正确服务端库**：按上述步骤恢复最新库并离线核对设备撤销与禁录后开放服务，再在各暂停客户端停机保护原缓存并执行 `node setup.mjs resume DATA`，核验水位匹配后解除暂停（见 [配置与恢复](configuration.md#同步暂停与人工解除)）。
   - **永久分叉且最新服务端库无法找回**：水位不匹配，`node setup.mjs resume DATA` 无法解除暂停。此时应将原服务端数据库、所有插件目录与离线队列（含 `homes.sqlite` 及其 `-wal`、`-shm`、`-journal`，如有）、旧凭据和已有备份完整离线封存，**不要盲目清库或删除缓存，未确认各设备状态前不要开启归档**。仅在所有者确认接受数据缺口并人工重建时，推荐启用**全新空服务库与新签发凭据**（避免把可能仍含已禁录内容的旧库直接上线），按 [配置与恢复](configuration.md#同步暂停与人工解除) 的重建步骤逐设备留存原缓存、重设永久禁录、排除会话和“仅新消息”等单独授权，并人工核对遗漏队列、旧信件与进行中交接（不能盲目重放）。原 GitHub Markdown 备份仓库因防回退校验不会自动接受全新历史，须保留原仓库并按需启用新的私有仓库。
5. **其他边界**：
   - GitHub Markdown 备份只含可读文本，不含设备令牌、在线状态、服务端游标和完整禁录表，不能直接还原为 Homes 服务的协议数据库，也不作为可执行或可重放指令。
   - 执行永久禁录后，本机与 Homes 服务停止收录、拒绝历史复活并从当前检索与后续备份中移除该会话；但底层磁盘块、此前已提交的 Git 历史、已有离线副本或其他会话已引用的内容无法保证抹除。

### 备份排除项

- 不要把客户端或服务端的令牌与配置文件（`*.token`、`homes.json`、`device.json`、`github.token`）提交到 Git 仓库或混入明文备份。
- 不要在服务运行时直接裸拷贝 `homes-server.sqlite` 及其 `-wal`、`-shm` 文件。
- 不要在多台设备之间共享或复制同一个客户端设备目录（`~/.pi-homes/<chronicle|courier>/<哈希>/` 下的 `homes.json` 与 `homes.sqlite`）。
