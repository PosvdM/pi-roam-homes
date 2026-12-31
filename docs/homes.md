# Homes 服务与备份

Homes 服务（`services/homes/server.mjs`）是 Pi Roam Homes 的常驻同步服务，在受控主机上用明文 SQLite 保存多台设备的对话归档与信件，通过 HTTP 与 WebSocket 向各设备上的 Chronicle 和 Courier 插件同步数据。独立备份脚本（`services/homes/backup.mjs`）可按需把快照导出为可读 Markdown 并推送到 GitHub 私有仓库。

两个插件仍独立安装与授权，默认全部关闭。不使用 Homes 服务时，插件可继续使用 [配置与恢复](configuration.md) 中的 GitHub 加密分块或本地目录模式。

## 架构与模式分工

- **Homes 服务（`services/homes/server.mjs`）**：单进程常驻服务，管理设备令牌、持久递增序号 `seq`、权限过滤与在线状态。仅监听本机回环地址 `127.0.0.1`，对外 TLS 终止由外部反向代理完成。
- **插件客户端（`packages/core/hub.ts`）**：Chronicle 与 Courier 在各自的设备目录下读取 `homes.json`，在本地 `homes.sqlite` 维护缓存、离线队列与授权元数据。同一台设备的一份令牌可同时供两个插件使用，但两插件的本地缓存与授权相互独立。
- **可读 Markdown 备份（`services/homes/backup.mjs`）**：独立运行的定时导出脚本，默认关闭。通过 `readSnapshot(dir)` 同步只读读取一致快照，过滤已禁录会话，不读取设备令牌或在线状态。

模式选择严格按本地配置决定：插件设备目录中存在 `homes.json` 时只使用 Homes 模式，配置非法、凭据错配或断线时不会回退到旧模式；不存在 `homes.json` 时才读取 `device.json` 走 0.1.1 的 GitHub 密文分块或本地目录模式。升级插件不会默认切换模式，也不会自动迁移旧数据、凭据或授权。

## 运行环境与命令

运行 Homes 服务和备份脚本需要 Node.js 26.15.1 或更高版本；服务端运行时依赖为 Node.js 内置模块与 `ws`（`8.23.2`）。

### 获取服务代码

两个 npm 插件包不含服务端。在服务器上取得本仓库中与插件版本对应的提交，在仓库根目录运行 `npm ci --omit=dev --ignore-scripts`，只会安装 `ws`。服务和备份脚本直接引用 `packages/core/` 中的 TypeScript 源码，须保留仓库目录结构，不能只复制 `services/homes/`。以下命令都在仓库根目录运行。

### 服务与设备管理 CLI

以下示例使用虚构数据目录 `/var/lib/pi-homes` 与虚构设备名 `desk`、`laptop`。请替换为实际路径与设备名。

```sh
# 启动常驻服务（仅绑定 127.0.0.1，默认端口 8787）
node services/homes/server.mjs serve /var/lib/pi-homes 8787

# 注册设备并将 32 字节随机 base64url 令牌写入新建的 0600 文件
node services/homes/server.mjs add /var/lib/pi-homes desk /private/path/desk.token

# 撤销设备令牌（立即禁止后续认证）
node services/homes/server.mjs revoke /var/lib/pi-homes laptop
```

- 设备名须符合 `packages/core/device.ts` 的规则：1 至 40 位小写字母、数字、短横线或下划线，且以字母或数字开头（`/^[a-z0-9][a-z0-9_-]{0,39}$/`）。
- `add` 仅新建目标文件并设为 `0600` 权限，避免覆盖已有凭据。
- 撤销后可用同一设备名重新登记来更换令牌。同名设备继承原有身份，能读取发给该设备名的旧信件，原有禁录也继续有效。只为同一台设备重新登记，其他设备使用新的设备名，不要重用旧身份。
- 每个设备持有一份可撤销的 32 字节随机 base64url 令牌，同一设备上的 Chronicle 与 Courier 可复用该令牌。

### 模块导出接口

`services/homes/server.mjs` 同时导出以下接口供测试或受控集成使用：

- `startHomes({ dir, port: 0 }) -> Promise<{ url: string, close(): Promise<void> }>`：在回环地址启动服务，返回的 `url` 为不含尾斜杠的 `http://127.0.0.1:<端口>`。
- `registerDevice(dir, device): string`：同步注册设备并返回令牌，可在服务运行时调用。
- `revokeDevice(dir, device): void`：同步撤销设备令牌，可在服务运行时调用。
- `readSnapshot(dir): BackupSnapshot`：同步只读读取一致快照。保留 `forget` 标记并排除已禁录会话的归档页，保留已撤销设备的历史记录，同一归档条目按 `device/session/conversation/entry` 去重，不包含设备令牌。

## 安全部署方案

Homes 服务以明文保存对话与信件，部署和运维必须落实以下边界：

### 仅回环监听与反向代理

- 服务进程只监听 `127.0.0.1`，不直接绑定公网或局域网网卡。
- 使用受控的反向代理（如 Nginx、Caddy 或同级组件）在前端终止 TLS，仅对外提供 `HTTPS` 与 `WSS`。
- 反向代理须正确支持 `/v1/watch` 的 WebSocket 升级转发，保留 `Authorization` 请求头，且不开启会丢失认证头或跳转目标的 HTTP 重定向。客户端同样禁止跟随重定向。
- 服务端拒绝带有外部 `Origin` 请求头的浏览器请求；反向代理不要改写或伪造 `Origin` 来绕过校验。

### 最小权限与文件保护

- 为 Homes 服务创建独立的低权限系统账户，只授予其对数据目录（如 `/var/lib/pi-homes`）的读写权限，将数据目录权限设为 `0700`。
- 令牌文件须保持 `0600`（仅属主可读）。通过可信渠道把令牌文件复制到客户端设备并完成 `setup.mjs homes` 后，立即删除中转副本。
- 令牌与其他凭据不得写入 URL、请求查询参数、进程日志、Git 仓库或备份文件。
- 设备丢失、报废或疑似令牌泄漏时，立即在服务端执行 `node services/homes/server.mjs revoke DIR DEVICE`。撤销后该设备的 HTTP 与 WebSocket 认证即刻失效。

### 升级不默认切换

- 从 0.1.1 升级两个插件时，已有 `device.json` 实例继续以旧模式运行，不会自动接入 Homes 服务，也不会自动迁移历史密文、凭据或会话授权。
- 切换到 Homes 服务需由所有者手动在客户端执行 `setup.mjs homes` 配置，并在插件设置页重新核对授权。

## 同步协议与数据限制

公共类型与路径常量定义在 `packages/core/homes.ts` 的 `homesPaths`。

### 认证与身份规则

- 所有 HTTP `GET` 与 `POST` 请求必须携带 `Authorization: Bearer <令牌>`。
- WebSocket 连接 `/v1/watch` 建立后，客户端在首帧发送 JSON `{"channel":"chronicle"|"courier","token":"<令牌>"}`，令牌不放在 URL 中。
- `POST` 请求体只允许 `key` 和 `data` 两个字段；携带额外字段（如 `device`、`seq`、`from`、`author` 等）直接拒绝（`400`）。服务端严格从认证令牌解析设备身份。

### 端点与状态码

| 端点 | 方法 / 协议 | 行为 |
| --- | --- | --- |
| `/v1/devices` | `GET` | 返回 `DevicePresence[]`（`{ device, online, lastSeen }`），包含请求设备自身且将其排在首位；客户端核对首位设备名与本地配置一致，防止令牌错配。`online` 仅在设备存在已认证的 `/v1/watch` WebSocket 连接时为 `true`，HTTP 轮询只更新 `lastSeen`。 |
| `/v1/chronicle` | `POST` | 提交单条 `Submission<"chronicle">`（仅含 `key`、`data`）。返回 `200` 及 `Receipt`（`{ id, seq }`）。 |
| `/v1/chronicle?after=<seq>` | `GET` | 返回 `Changes<"chronicle">`（`{ items, through, more }`），列出 `seq > after` 且按 `seq` 递增的归档更新。 |
| `/v1/courier` | `POST` | 提交单条 `Submission<"courier">`（仅含 `key`、`data`）。返回 `200` 及 `Receipt`（`{ id, seq }`）。 |
| `/v1/courier?after=<seq>` | `GET` | 返回 `Changes<"courier">`（`{ items, through, more }`），仅含当前设备为 `from` 或 `to` 的信件与回执。 |
| `/v1/watch` | `WS` | 首帧认证通过后服务端立即推送 `Wake`（`{ channel }`）触发首次拉取；此后有变更时仅推送 `Wake`，客户端通过 HTTP 增量拉取。无推送时客户端每 30 秒定时拉取兜底。 |

提交与拉取遵循以下约定：

- **幂等与去重**：客户端 `key` 须满足 `/^[A-Za-z0-9_-]{1,64}$/`，服务端固定生成 `id` 为 `<device>/<key>`，按 `channel + device + key` 去重。首次提交与同键同内容的重试均返回 `200` 及原 `Receipt`；同键不同内容返回 `409`。
- **`POST` 错误与队列处理**：
  - `400`（结构不合法、含额外字段或超限）、`403`（无权限）与 `409`（键冲突、交接冲突或已禁录）均为永久拒绝，客户端将其移出待发送队列并报告错误，不得视作成功。
  - 仅当 `409` 响应体为 `{"error": "forgotten"}` 时表示目标会话已被禁录。
  - `401`（令牌无效或已撤销）保留待发送队列并报告错误，待凭据恢复有效后可继续同步。
  - `429` 与 `5xx` 表示限流或暂时不可用，客户端保留队列并退避重试。
- **游标与可见范围**：两个频道共用同一持久递增的 `seq` 序列，因此单个频道的返回结果以及权限过滤后的流都允许存在 `seq` 缺口。`through` 是客户端可安全推进的服务端游标，不得跳过尚未交付的更新。当 `GET ?after=<seq>` 传入的 `after` 大于服务端当前最大 `seq` 时返回 `409`，客户端须暂停同步并报错，不得自行重置游标。归档记录对组内已配对设备可见；信件与回执仅对信件的 `from` 和 `to` 可见。

### 载荷上限与业务校验

- **通用上限**：单个 `POST` 请求 JSON 体积上限为 `512 KiB`。
- **编年史（`chronicle`）**：
  - 每次 `page` 批量包含 1 至 64 条消息，单条原始消息不超过 `131072` 字符，单批序列化大小约 `256 KiB`；可选会话标题 `title` 由客户端限制为 1 至 200 字符或省略，服务端接受最多 1000 字符。
  - 归档条目按 `device/session/conversation/entry` 定位与去重。
  - 禁录（`forget`）按 `device + session` 生效；已禁录的会话拒绝后续归档写入并返回 `409`（`{"error": "forgotten"}`），阻止历史复活。
- **信使（`courier`）**：
  - 字段长度沿用 `packages/courier/contract.ts`（正文 1 至 6000 字符、主题标题 1 至 80 字符、核对清单每项 1 至 512 字符、`key` 1 至 64 字符、`id` 1 至 110 字符）。
  - 固定信箱的普通信省略 `topic` 与 `title`；按任务分信时两者须同时存在，且 `topic` 格式为 `<发起设备名>/<随机 UUID>`。
  - 权限与地址校验：收件地址未登记或已撤销、发件方不是原信双方、向未获邀的主题发信、或步骤中的 `to` 不是原信对方时均返回 `403`；向已撤销设备发送 `received` 回执属于例外，允许提交。
  - 同一主题的续发仅允许已加入成员（最初发起设备，或此前被主题现有成员邀请过的收件设备）。
  - 回信与交接步骤（`step`）仅允许原信双方提交，不按标题匹配：`letter` 始终指向原信 `id`；`parent` 指向原信 `id`，其中 `release` 指向对应的 `ready`，`take` 与 `return` 指向对应的 `release`。交接状态以服务端先到为准，步骤顺序错误、`parent` 不匹配或重复步骤均返回 `409`。`received` 为收件插件收到来信后自动发送的设备回执。

## 可读 Markdown 私有备份

`services/homes/backup.mjs` 将 Homes 数据库中的对话归档与信件导出为可读 Markdown 并推送到指定的 GitHub 私有仓库。该脚本默认关闭，须由运维方按需配置独立的系统定时任务（如 systemd timer 或 cron）调用：

```sh
node services/homes/backup.mjs /var/lib/pi-homes owner/homes-backup
```

### 备份安全要求

- **仅使用明文私有仓库**：备份内容为明文 Markdown，目标仓库必须是仅本人可访问的 GitHub 私有仓库，不得使用公开仓库、fork 或组织内部可见仓库。
- **最小权限凭据**：为备份任务分配仅限该目标私库写入权限的独立凭据，与插件令牌及日常开发账号隔离。
- **不导出敏感状态**：备份通过 `readSnapshot(dir)` 读取，保留 `forget` 标记并排除已禁录会话的归档页，保留已撤销设备的历史记录，同一归档条目按 `device/session/conversation/entry` 去重，不包含设备令牌、在线状态与心跳记录。

### 目录结构与时间基准

所有备份路径与时间线统一使用**北京时间（`Asia/Shanghai`）**，由 `packages/core/homes.ts` 的 `archiveTime(at)` 按消息原始时间戳计算，不取服务器所在时区，也不取补传时间。

```text
2026/
  README.md                               # 按时间列出当年对话和通信
  05/
    README.md                             # 按时间列出当月对话和通信
    12/
      README.md                           # 按时间列出当日对话和通信
      desk/
        0930-报表排查-a1b2c3.md             # 单设备单个会话当日归档
      laptop/
        1415-接口核对-d4e5f6.md
letters/
  ...                                     # 信件归档，按任务与北京时间分日组织
```

- **对话归档**：路径为 `YYYY/MM/DD/<设备>/<HHmm>-<标题>-<短号>.md`。每个会话每天生成一份文件；跨越多日的会话在文中保留前一日与后一日的互链。
- **时间索引**：年（`YYYY/README.md`）、月（`YYYY/MM/README.md`）、日（`YYYY/MM/DD/README.md`）索引按时间列出对应范围内的对话归档和通信记录。
- **信件归档**：位于 `letters/` 目录下，按任务与北京时间分日存放。

## 独立离线副本、恢复边界与排除

### 独立离线副本

GitHub Markdown 备份面向人工阅读与文本留档，不能替代数据库备份。请在受控主机上另行维护 Homes SQLite 数据库的独立离线副本：

- 使用 SQLite 一致性备份方式（如 `sqlite3 <数据库> ".backup '<目标文件>'"` 或等效在线备份 API）生成快照，加密后存放到独立于服务器与 GitHub 的离线介质。
- 定期校验离线副本的完整性与可解密性。

### 恢复边界

- **服务端状态恢复**：重建 Homes 服务需要 SQLite 一致性备份，以保留 `seq` 游标、幂等记录、禁录标记与设备配置。若服务端数据库回退到较早的备份导致客户端本地游标大于服务端最大 `seq`，拉取会返回 `409` 并暂停同步（客户端不会自行重置游标），须先核对服务端状态再做人工恢复。
- **Markdown 备份边界**：GitHub 私有仓库只含已导出的可读文本，不包含设备令牌、在线状态、服务端游标和完整禁录表，不能直接还原为 Homes 服务的协议数据库。
- **禁录与历史副本**：在原设备执行永久禁录后，Homes 服务停止收录并拒绝历史复活，后续新生成的备份也不再包含该会话；但此前已经提交到 GitHub 历史或保存在离线副本中的旧内容不会被自动抹除。

### 备份排除项

- 不要把客户端或服务端的令牌文件（`*.token`、`homes.json`、`device.json`、`github.token`）提交到 Git 仓库或混入明文备份。
- 不要在服务运行时直接裸拷贝 SQLite 主文件及其 `-wal`、`-shm` 临时文件。
- 不要在多台设备之间共享或复制同一个客户端设备目录（`~/.pi-homes/<service>/<哈希>/` 下的 `homes.json` 与 `homes.sqlite`）。
