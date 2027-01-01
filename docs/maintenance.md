# 实现与测试

## 组件与构建

仓库包含两个独立的 Pi Roam 插件、公共核心源码以及常驻 Homes 服务：

- `packages/chronicle`、`packages/courier`：各自声明 Pi Roam 1.12 的契约、设置页、服务端与工作进程。
- `packages/core`：内部公共源码目录，不是插件。`homes.ts` 定义 Homes 服务、两个插件与备份脚本共用的纯 TypeScript 类型（含 `tasks`、`retention` 通道及 `BackupSnapshot`）、路径常量（`homesPaths`）及北京时间换算函数 `archiveTime`；`hub.ts` 提供 Homes 客户端本地缓存与离线队列封装；`settings-ui.tsx` 与 `settings-ui.module.css` 提供两个插件设置页共用的状态行（`SyncLine`）、折叠区（`Fold`）与行内确认（`InlineConfirm`）组件；其余模块实现旧模式配置、加密分块、GitHub 传输、本地目录传输与通用策略。修改公共代码后须检查两个插件包与 Homes 服务。
- `services/homes`：独立运行的常驻 Homes 服务（`server.mjs`、`store.mjs`、`protocol.mjs` 及任务、永久收录模块）与可读 Markdown 备份脚本（`backup.mjs`）。运行环境、依赖、[离线激活](homes.md#永久收录的离线激活)、协议和备份规则见 [Homes 服务与备份](homes.md)。

`scripts/build.mjs` 把 `packages/core/` 中的公共源码（`.ts`、`.tsx` 与 `.css`，排除 `cli.ts`）复制到两个插件各自的 `core/`，改写相对路径，附上 `configuration.md` 和 `homes.md`，生成包含 `core/*.ts` 与 `core/*.tsx` 的 `tsconfig.json`、包清单和 `setup.mjs`。插件以 TypeScript 源码交付，Roam 负责加载。`setup.mjs` 由 esbuild 独立打包，只依赖 Node.js。源目录不能直接安装。

- `npm run check`：执行 TypeScript 类型检查、Biome 格式与规则检查（覆盖 `packages/`、`scripts/`、`services/`、`test/`）、插件构建，并对两个构建目录分别运行 `pi-roam plugin check`。
- `npm test`：覆盖采集、权限、加密、索引、编年史浏览与收录管理、Homes 服务与备份、离线队列、水位防分叉、交接、任务账本、隔离容器、任务执行与调度、任务恢复命令、GitHub 模拟响应与端到端流程。测试仅使用回环地址、临时目录、虚构数据、脚本模型与受控 `testHarness`，不调用真实外部服务或模型。每个端到端测试文件会启动多个 Roam 实例，争用 CPU 时容易超时，因此测试文件逐个运行。
- `npm run test:page`：运行 `test/` 下全部 `*.page.mjs` 页面测试，通过临时 Chrome 和手机视口验证两个插件共装时的设置入口、未配置状态、Homes 在线/队列视图、重载后的启用状态、原生聊天页中的信使工具卡与来信卡片、跨设备任务设置页，以及编年史阅读页与收录设置测试（随 `*.page.mjs` 一并纳入）。CI（`.github/workflows/check.yml`）在独立并行的 `page` 任务中运行 `npm run test:page`。Windows 上测试不加载 SSH，`test/links.mjs` 只给测试和插件检查进程提供目录联接。
- `npm run packages`：先运行检查，再执行 `npm pack`。验证包时，把两个压缩包中 `package/` 下的内容分别解压到同一临时目录中的 `chronicle/` 和 `courier/`，将 `HOMES_PACKED_DIR` 指向临时目录再执行 `npm test`。端到端测试会加载解压的插件。版本号取自各包的 `plugin.json`。发布前核对包内容、版本和目标仓库；本地打包产物用于验证，不是从 npm 下载的正式包。这些脚本都不发布。

## 发布

两个插件沿用独立的 PR 检查（`.github/workflows/check.yml`）与发版工作流（`.github/workflows/publish.yml`）。

发版前更新目标插件的 `plugin.json` 版本号和 [更新记录](../CHANGELOG.md)。合并后，在通过检查的提交上为对应插件创建 GitHub Release，标签格式为 `chronicle-v0.3.0` 或 `courier-v0.3.0`。两个包在 npm 上各自授权同一仓库的 `publish.yml` 使用可信发布。工作流核对标签与 `plugin.json` 版本号、构建并测试两个包，只发布标签对应的压缩包并附带来源证明。发布后核对 npm 的 `latest` 和安装包。公共代码变更如需同时交付，应分别创建两个 Release。

## Homes 客户端同步与缓存

Homes 服务端实现、HTTP/WS 协议、水位校验与备份格式见 [Homes 服务与备份](homes.md)。插件客户端通过 `packages/core/hub.ts` 接入：

- `configureHub(dir, { url, device, token })` 同步写入 `dir/homes.json`（权限 `0600`）。`url` 仅接受无路径的 `https://` 源地址，或本地测试用的回环 `http://127.0.0.1`、`http://[::1]`（不接受 `http://localhost`）。若已有 `homes.json` 或任一通道缓存绑定了不同服务地址或设备名，配置会拒绝覆盖；仅允许同设备、同地址更换令牌。`dir` 由 `packages/core/config.ts` 的 `directory(service, dataDir, home)` 确定。
- `openHub(channel, dir)` 同步打开对应通道的 `Hub<C>`；仅在 `homes.json` 不存在时返回 `undefined`，由插件转入旧模式检查。若 `homes.json` 存在但内容非法或缓存归属不匹配，启动报错且不回退旧模式。
- 独立通道复用同一插件的 `homes.json`，`openHub("tasks", dir)` 打开 `tasks.sqlite`，`openHub("retention", dir)` 打开 `retention.sqlite`。每个通道单独维护队列、游标、水位和暂停状态。`packages/core/cli.ts` 按插件限制 `resumeHub` 的通道参数，命令见[同步暂停与人工解除](configuration.md#同步暂停与人工解除)。
- **永久收录通道**：
  - `supportsRetention?()` 反映 `/v1/devices` 宣告的能力。即使其他通道已核验过，独立通道收发和恢复前仍须自行核对设备和响应头。缺少能力时不访问 `/v1/retention`，不订阅该通道，保留待发项。
  - `canPush` 只用于 `retention`。普通通道未就绪时返回 false（抛错同样处理），Hub 本轮视为无可发送项，继续拉取，既不出队也不报拒收。恢复后再用 `beforePush` 逐项核对本机是否仍有永久档案、是否有禁录。此处返回 false 或抛错会删除待发项并以状态 0 通知 `onRejected`，不能用来表示临时断线。两者都不能撤回已经发出的请求。
  - 客户端入队和服务端接收共用 `packages/core/retention-wire.ts` 校验固定键和内容。归档页与永久标记不在同一事务中发送；`409 page_missing` 时保留标记并在内存记录当时水位，完整拉取且水位提高后才在该进程重试，不阻塞其他标记。其他业务拒绝除 `409 forgotten` 外也不撤回标记，详见[载荷上限与业务校验](homes.md#载荷上限与业务校验)。
  - 正在同步时再点“立即同步”，Hub 会合并同步请求。除 `409 forgotten` 外，刚被拒收的永久标记仍保留在队列中，可能要等到下一次定时同步（通常约 30 秒后）才会重试。
- **任务通道扩展能力**：
  - `supportsTasks?(): boolean`：仅在 `/v1/devices` 成功响应携带 `X-Homes-Tasks: 1` 时为真。
  - `live?(): boolean`：当前进程已完成至少一次完整拉取（`more = false`），且最近一轮未失败、未暂停、未关闭、距上次完整拉取不超过 90 秒时为真；缺少该方法时任务账本按不可启动处理（fail-closed）。
  - `beforePush?(update): boolean`：`tasks` 和 `retention` 都在上传前调用。任务通道按以下规则处理。待发 `policy` 优先按序上传，被更新策略取代的过时开启策略会被拦下；发送 `dispatch`/`followup`/`running`/`result`/`question`/`failed` 前先核对本地双方策略再调用 `beforePush`；`stop`/`stopped`/`refused` 与全关 `policy` 始终放行。被拦下的记录从 `hub_updates` 安全删除（不写入 `hub_rejected`），并以 `status = 0` 调用 `onRejected` 撤回临时视图，不阻塞其余队列。
- `Hub<C>.db` 是该通道独立的 `DatabaseSync` 实例（普通通道文件位于 `dir/homes.sqlite`，权限 `0600`，`synchronous=FULL`、`secure_delete=ON`），供缓存队列（`hub_updates`）、状态与水位（`hub_state`）、拒绝记录（`hub_rejected`）、权限配置与主题映射共用。不兼容带历史记录但缺少位置标识的旧内部测试库，遇到时直接安全拒绝。
- `start(consume, signal)` 在开始联网前先分批同步回放本地缓存，再异步连接服务端；`consume` 只同步更新本地内存视图，不在其中发信。
- `publish(input, commit)` 在同一事务中原子完成首次入队（`seq = 0`）与 `commit`，消费函数同步收到本机 `seq = 0` 的更新，并由 Hub 自动安排异步发送；同键同内容重试直接返回原记录且不再执行 `commit`。重放和服务端拉回同 `id` 记录时均须保持幂等。
- **自动唤醒与手动同步**：`hub.wake()` 触发同步但保留过去的拒收提示；`hub.sync()` 只用于“立即同步”，会清除 `hub_rejected` 中的提示。两个插件分别处理自己的普通通道和已初始化的独立通道。编年史还会检查是否可以打开永久标记缓存并唤醒调度。两种调用都不清空队列、撤销禁录或解除历史分叉暂停。
- **水位证明与持久暂停**：
  - 每个通道持久化见过的最大 `seq + anchor`，包括已送达的 `POST` 回执。该水位可以高于已读游标，幂等重试返回的较小序号不能覆盖它。所有同步频道按[认证、水位与协议头](homes.md#认证水位与协议头)发送和核对 `X-Homes-Checkpoint`。
  - 收到确证的 `409 history_changed` 或检测到水位回退时，保留队列并持久暂停对应通道。重启、换令牌或“立即同步”均不能解除暂停。
- **队列与协议错误处理**：
  - Hub 仅把具备 `X-Homes-Protocol: 1`、一致回传 `X-Homes-Checkpoint` 且状态码与错误码相符的 `400 invalid`、`403 forbidden`、`409 conflict`、`409 forgotten` 作为永久拒绝处理：普通记录移出 `hub_updates`、记入 `hub_rejected` 并经 `onRejected(item, status)` 撤回 `seq = 0` 临时视图（`409 forgotten` 直接移除该页不报错）。被拒记录重启后不回放，同一 `key` 可重新入队。
  - 交接步骤须收到 `seq > 0` 的同 `id` 更新才算得到确认。
  - 未确认的 `forget` 优先于拉取和普通记录发送；若被服务端拒绝，本机仍保持禁录生效且保留在队列中不移出，当轮跳过以免阻塞其他记录，后续同步自动重试。
  - `428 checkpoint_required` 视为临时代理错误，优先于业务响应语义：保留待发送队列并退避重试，既不触发持久暂停也不解除暂停。反向代理返回的 `400`/`403`/`409`/`413`（无 `X-Homes-Protocol: 1`、HTML 错误页、错误码不匹配或未一致回传水位头）以及所有 `413` 响应一律保护队列并退避重试，不丢弃待发送记录。`401` 保留队列并报错；`429`、断线或 `5xx` 保留队列并按指数退避（上限 60 秒）重试。错误和日志禁止包含令牌或其他秘密。
- `afterPull` 在拉取完成后运行，负责生成设备回执（如信使的 `received`）。离线时 `devices()` 保留上次设备列表但全部显示为离线。`close()` 释放网络连接与数据库资源。

两插件的设置契约 `Overview` 包含可选字段 `transport?: "homes" | "github" | "folder"` 和 `devices?: { device: string; online: boolean; lastSeen: number }[]`。处于 Homes 模式时，服务端返回 `transport: "homes"` 及来自 `hub.devices()` 的设备在线状态，设置页借助 `packages/core/settings-ui.tsx` 的公共组件展示状态行、“同步方式”“离线队列”“上次同步”延迟提示与“设备状态”；其中设备名单取自最近一次与服务端的通信，两插件在同步出错、延迟、状态读取失败或本机未在线时均不再据此显示在线或离线。旧模式不要求显式填充这两个字段。

## 永久收录与备份快照

- `services/homes/activate.mjs` 是唯一的 v2 到 v3 切换入口。在 `updates` 写入一条占用全局序号的 `cutover`（设备 `@server`、键 `v1`、`session` 为 NULL），事件数据为 `{kind:"cutover",freeze,tip}`。`freeze` 是小于切换序号的非负整数。基线为 0 时 `tip` 为 `null`，否则为旧备份末尾事件的 `{e,u}`（来源和事件标识摘要）。这条事件不向客户端分发，但同步游标能越过它，位置证明与其他事件相同。`retention-store.mjs` 在服务打开 v3 库时校验切换记录，缺失、重复或格式错误时拒绝启动，不回退到 v2。
- `store.mjs` 的 `readSnapshot` 在同一个只读事务内按库版本分流。v3 调用 `retention-backup.mjs` 的 `readRetentionSnapshot`，先按索引列和禁录表决定哪些页可导出，再读取允许导出的正文。`BackupSnapshot.retention`（`packages/core/retention-backup.ts`）含切换信息、永久与禁录会话的标识摘要、全量事件序列。未导出的页只参与历史校验，不把正文交给渲染器。
- `BackupSnapshot.chronicle` 的元素为 `StoredUpdate<"chronicle"> | BackupCutover`。v3 快照含一条仅用于备份的 `BackupCutover`，用于检测 `retention` 丢失；它不是同步协议中的 `ArchiveUpdate`。将完整快照传给 `markdown.mjs` 的 `renderBackup`，再在同一进程将返回值原样传给 `github.mjs` 的 `pushBackup`，复制文件集合会丢失校验用的历史信息。修改 `backup-lineage.mjs` 的摘要算法时须考虑已有仓库的[历史校验](homes.md#切换后的历史校验)。
- 相关测试：`test/homes-retention-wire.test.mjs`（通道与兼容性）、`test/homes-retention-backup.test.mjs`（切换、筛选与防回退）、`test/homes-retention-resume.test.mjs`（构建后的恢复命令）。

## 旧模式存储与同步

不启用 Homes 模式时，插件沿用 `device.json` 与 `local.sqlite`（配置和恢复步骤见 [配置与恢复](configuration.md)）。

`device.ts` 用设备的 Ed25519 私钥签署带用途和版本的载荷。签名和内容一同压缩，用 AES-256-GCM 加密。每个分块使用随机 12 字节 nonce。HKDF-SHA256 从 32 字节恢复密钥按插件和版本派生密钥。解密、限制解压大小、核对公钥和签名后，业务模块还要检查结构。更改格式需升级协议并保留旧数据的读取路径。

`journal.ts` 在 `local.sqlite` 的 `blocks` 表保存密文。发件先写本地事务，再更新内存视图。`pending=1` 的同一对话短消息可以合并，开始上传后固定密文，失败按原 ID 重试。禁录标记校验并落库后立即应用，不等其他下载完成。普通收件校验后暂存，清单收齐后分批导入。遇到权限或限流错误时停止当轮。下载单个分块遇到超时、5xx 或连续三次失败时停止下载，但仍会尝试发送本机队列。缺块时普通收件等待下轮补齐。大小或摘要错误的分块单独跳过并提示，不阻塞其余分块。“上次同步”记录最近一次完成清单处理与当轮上传的时间，离线重启后仍可查看；仍需核对待同步数量和错误提示。导入必须幂等。未配对分块只记 ID 和声称的设备名，修正信任关系后重启重读。撤销公钥仍用于辨认旧签名，不导入该身份的数据。远端缺失已有分块不会触发本地删除，也不会自动重传所有已确认的历史。

`auth.ts` 默认只读设备目录的 `github.token`。显式选择 `gh` 时，配置脚本从 PATH 的绝对目录中找到可执行文件并试读登录状态，成功才保存路径。服务端直接执行固定参数的 `gh auth token --hostname github.com`，不经 shell，排除 `GH_TOKEN`、`GITHUB_TOKEN` 和 `GH_DEBUG`。并发请求共用一次读取。读取失败时允许立即重试，成功时在内存中复用结果十秒，不把子进程输出写入配置或错误。服务端使用的账号可能与配置时不同，切换后应重新核对同步结果。

`github.ts` 检查私库、仓库名和 fork 状态，按默认分支的提交树列出 `<插件>/v1/<前两位>/<密文 SHA-256>.bin`。写入用 Contents 接口，只创建文件，不更新旧文件。读取用文件树中的对象编号请求 Git Blob，按密文摘要校验。Contents 接口可能把不含空字节的短密文当作文本转码，即使请求原始格式也不能用它读取密文字节。重复上传遇到 422 时先查当前路径的对象编号，再读 Git Blob 对照。并发冲突、限流、断线等失败按轮重试，间隔最多为正常轮询的 16 倍。每轮最多拉取 240 个、串行上传 40 个分块，每次写入单独提交。仓库增长、API 配额、长期缺块都可能延迟同步；签名不证明远端清单完整或最新。

## 编年史

授权保存在本机，代理无权自行打开；Homes 模式（`homes.sqlite`）与旧模式（`local.sqlite`）共用授权、游标、补录与本地检索逻辑，但各自数据库独立，高级设置中的自动归档/主代理检索（`defaults`）和单独会话授权不互相继承。代理查询和采集端上报都由服务器检查实例成员，采集会话取自已认证的工作进程。工作进程只给主代理注册工具。多成员使用、本机文件访问权限和对话曾经分享过的情况，不能靠插件隔离。

- **单人私人会话判定（`packages/core/personal.ts`）**：编年史的自动归档/主代理检索（`defaults`）与信使按任务分信共用该判定，同时检查会话自身和会话代理的共享名单（只对会话代理有权限的群组也算共享），并沿上级工作区向上一直检查到根工作区。凡是仍可兑换（未过期且未用完次数）且能让兑换者进入该会话的邀请链接均视为共享；遇到 `Private` 工作区时普通角色停止向下继承，但上级工作区的 `Admin` 邀请链接仍可穿透并算共享。指向特定对象的上级邀请，以及已过期或已用完的邀请不影响判定。

开启归档时服务端通过 `Scan` 找到工作进程。仅新消息模式记录 Durable 所有对话中最大的条目编号，以免系统时钟差异或切换分支带入旧消息。补录和后续提交都从服务端游标开始，在主对话和继承范围内读取。单条最多 131072 个 UTF-16 码元，序列化后还须能装入 256 KiB 批次；超限整条跳过。采集游标和对应写入在同一事务提交。

- **安全标题**：Homes 模式仅在非“仅新消息”归档时提交安全的会话名称作为 `title`（单行截断至 200 字符）；“仅新消息”模式一律省略 `title`，避免泄露授权前的首条输入。若标题疑似含凭据，或来源于插件、其他代理、非所有者（自动归档下）或疑似含凭据的首条输入，同样省略 `title`。
- **补录等待上限与重扫**：补录受已唤醒工作进程名额上限（4 个）约束；若补录启动的进程一直被使用而未退出，最多等待 60 秒即将其余会话计为失败并留待重试，既不强行结束正在使用的进程，也不超出名额上限启动新进程。存在未完成或失败会话时，“重试未完成会话”仅重试这些会话；全部分批完成后，点击“重新扫描”会清空已扫描记录并对所有符合条件的会话做全量检查（Homes 模式跳过本机已收录的条目）。异常断电或插件停用期间漏掉的消息，在重新打开该会话或执行“重新扫描”后补录。若 Roam 会话库回退到更早的备份，旧游标可能超前，须重新评估补录范围。
- **被拒页面重试**：Homes 模式在 `submitted` 表记录已提交页面的状态。若页面被 Homes 服务拒绝，`onRejected` 从本地检索索引撤回该页并将对应会话（含正在归档的手动授权会话）计入扫描失败；点击“重试未完成会话”时从被拒页之前回退游标重新扫描提交（已收录的消息不重复提交，手动授权会话的重试不要求未共享；“仅新消息”起点、暂停和永久禁录依然优先）。

`index.ts` 用内存 SQLite FTS5 trigram 检索长词，短词用字面子串匹配。日期是毫秒时间戳，左闭右开；指定时间范围后空关键词可浏览时间线。查询最多返回 30 条片段，读原文默认前后各 2 条、最多各 6 条。超过 384 KiB 时只返回中心消息。禁录只作用于发出标记的设备和指定会话（Homes 服务端同时按 `device + session` 拦截后续提交，阻止历史复活）。

### 活动时间与本机判定

- `capture.ts` 通过独立的 `ActivityFeed` v1 上报时间摘要，不改原 `Feed`。旧工作进程仍能提交档案，缺少活动摘要时不能仅凭已收录消息的时间判断到期。`from` 和 `report` 都按本机工作进程身份、成员、归档授权和“仅新消息”起点复核。
- 同一会话内各非子代理对话的真人输入和正常结束且无工具调用的助手回答都计入活动，包括正文被过滤的消息。继承条目在来源对话读取。报告含起点、扫描上限和新增活动的首尾时间及最大间隔，不含正文。活动游标独立于归档游标；起点已变化的报告不写入。
- `retention-store.ts` 在普通档案库（`homes.sqlite` 或 `local.sqlite`）保存本机状态、活动游标、最近一次收到删除通知的时间和天数变更记录，不依赖独立通道缓存。`retention-clock.ts` 按 Unix 毫秒计算，每天固定 86,400,000 毫秒，与备份按北京时间分日无关。天数范围和默认值须与 `contract.ts` 的 `RETENTION_DAYS` 一致。
- 首次完整扫描只按最后一次活动判断；之后若连续读取的活动足以证明曾达到当时的期限，即使又有新消息也转为永久。设备关机不暂停计时，但只有来源设备重新运行并核实后才能下结论。游标回退、活动时间不明或时钟异常时保守处理，不据此自动删除。调整天数按各时段实际生效的规则计算，不撤销永久收录。
- `RetentionRunner` 构造后即运行，独占 `Retention.observe`。首次检查或已到期时，在归档授权仍有效且原会话未归档时安排工作进程重读活动，补录期间让行。Pi 中已归档或找不到、因而无法复核的会话计入 `waiting`，不算同步故障。读取单条状态用 `entry(session)`，不要为列表的每行枚举整库。
- 调度器同时只有两个唤起名额。启动新进程时占用一个，名额已满或正在补录时将会话排到队尾，约 5 秒后再试。发现进程已退出时提前归还名额。即使用户一直使用该进程，读完活动时间约 60 秒后也会归还名额，其他会话可继续分批启动。复用仍在运行的进程不另占名额，进程何时退出由 Roam 决定。
- 读取失败或暂时无权读取时，从 1 分钟开始加倍延长重试间隔，最长 6 小时。已归档或查不到的会话不再按过期的重试时间反复查询。无法核实宿主状态时按退避间隔复查，还原期间约 1 分钟后再查，不因到期或重试时间已过而空转。

### 永久标记与删除通知

- `server.ts` 先启动 `Library` 并回放归档。`RetentionRuntime` 在 Homes 模式启动 `RetentionLink`，有 `retention.sqlite` 则先回放，没有则待服务声明支持后再建。随后恢复补录并启动调度。关闭时依次停止调度、标记通道和补录，最后关闭档案库。
- `RetentionLink.state` 按来源设备和会话查标记。只有 `seq > 0` 才是 `confirmed`；`local` 和 `pending` 都要求本机仍有未禁录的永久档案，区别是是否已入队。已禁录或没有可用记录时返回 `unknown`。有已确认标记时可据此恢复回退的本机状态，不能恢复已禁录的档案。
- `ready()` 要求普通通道声明支持永久收录，且两个通道的 `live()` 均为真。完整拉取后 90 秒内且没有已知失败、暂停、追赶更新或关闭才视为有效；短暂失联可能尚未被发现。两边的 `afterPull` 都会检查就绪状态，最后恢复的一方可唤醒调度。普通通道恢复还会用 `hub.wake()` 补发暂缓的标记。
- Pi Roam 1.12.0 先移除会话工作区，再在清理阶段调用 `SessionRemoved`。补录不等待清理完成。回调只为本机已有档案记录通知并唤醒调度，不等待联网，也不让记录失败阻塞 Pi 删除。归档不会触发通知，插件停用时错过的通知不能靠缺失补造。
- 通知只有会话 ID，无法区分清理重试与还原后的再次删除。`retention_removals` 保存待处理通知中最晚的接收时间，时钟回拨也不调早。已决定自动移除但尚未执行时又收到通知，须按新通知重新判断。若接收时间已达到或超过期限，不能证明删除时尚未到期，档案保留待核实。
- 调度分批查 `Things.archivedOf`，复查缺失项，查询前后核对 `restoring`。Pi 还原备份时暂缓核实和移除，即使已有通知也保留档案。确认原会话不存在后，按最近的通知接收时间判断；只有已完成扫描、能证明当时未到期且没有永久记录，才调用 `Library.forget`。执行前再次检查永久状态和通道就绪情况。旧服务或任一 Homes 通道未就绪时暂缓自动移除；旧密文和目录模式按本机状态处理。
- 收到删除通知后，若在非还原期两次查到原会话仍存在（含已归档），两次相隔至少 10 分钟，期间没有查到会话缺失，也没有收到新通知，`Retention.returned` 会清除旧通知、尚未执行的自动移除及待核实的结论。活动游标重置为 `-1`，待会话可读取时从授权起点复查，永久收录和已执行的禁录不受影响。若未观察到还原，又漏收再次删除的通知，就无法识别这次变化，仍可能执行旧的移除决定。
- 无法确定删除时是否已到期的档案保留给所有者决定。`RetentionRunner.pending` 含待核实的删除通知和未决档案，不计入发送队列。`Overview.pending` 合计归档与标记通道的待发项。手动或自动禁录都走原 `forget` 路径，清除本机单独授权、采集状态和收录记录，禁止再次补录，不调用 Pi 删除接口。

### 左侧栏阅读与管理

- **契约与权限**：`packages/chronicle/page-kind.ts` 的 `Browse` v1 由 `web.tsx` 注册到原生 `main` 视图。`view` 仅供浏览，`curate` 才授予 `keep`、`remove`。两者都限人类管理员，服务端再用 `gate` 限制到实例所有者。全局设置的 `Archive` 从 v2 演进为 v3，在 `manage` 下加入 `retention`、`setRetention` 和 `locate`，服务端保留 `accepts: { 2: {} }`。代理的 `query` 仍只有 `search` 和 `read`。
- **设置页核对本机会话**：`locate({ session })` 仅供实例所有者核对本机工作区，不查档案。`TargetNames` 不含已归档会话，设置页查不到名称时只对当前输入或展开的会话调用 `locate`。`active` 和 `archived` 可进入禁录确认，`other` 表示非会话工作区，`missing` 表示未查到。还原备份期间、查询失败或超时按 `unknown` 处理，可重新核对。查不到或无法核实都不能作为删除依据。
- **管理操作**：`RetentionOwner` 根据实例、设备、会话、设置、权限、可见消息版本、游标、收录及同步状态计算详情版本。列表版本不能用于写入。提交时重新核对来源、所有者和版本，不按标题或会话号单独定位。过期返回 `stale`，档案不存在返回 `missing`，远端来源拒绝写入。设置写入另核对天数版本。`forget` 独立复核权限和本机来源，不沿用页面的核对结果。已有本机档案时不要求原会话仍在；否则须重新确认本机会话为 `active` 或 `archived`，远端同号档案不能证明本机来源。
- **查询索引与服务（`index.ts`、`library.ts`、`server.ts`）**：
  - `sessions({ device?, query?, before?, limit? }) -> { ready, devices, sessions, more }`：按最近消息时间 `at` 降序及稳定键分页，`before` 取上一页末项的 `SessionCursor`；非空 `query` 做全文或标题匹配并给出 `preview` 与可选最新命中 `match`；`devices` 列出所有有档案的设备。
  - `messages({ device, session, direction: "older" | "newer" | "around", cursor?, limit? }) -> { ready, title?, messages, hasBefore, hasAfter, retention? }`：按 `(entry, conversation)` 升序输出，严格按 `(device, session)` 归组（不按标题或单独 `session` 合并，不混入子代理旁支）。`ready: false` 仅表示未初始化不可用，无权访问由 `gate` 另行拒绝。单次上限 50 条、预算约 320 KiB，超长消息至少返回一条完整原文。
- **页面组件（`page.tsx`、`page-list.tsx`、`page-reader.tsx`、`page-retention.tsx`、`page-shared.tsx`）**：地址路由仅包含设备、会话和可选消息游标，不含标题、正文或关键词；筛选条件保存在页面槽位中，不写入浏览器持久化存储。非所有者访问时只显示无权说明。阅读页仅为可管理的本机档案提供页内确认，已永久收录的档案仍可删除。

## 信使

固定信箱模式下每台设备绑定一个主代理会话；开启按任务分信后，每个主题对应一个本机会话（按上述 `personal.ts` 规则检查单人私人权限与祖先工作区邀请）。Homes 模式通过 `HomesPost` 封装 `Hub<"courier">`，旧模式通过 `SignedPost` 封装 `Journal`，两者共用权限与路由检查，数据库相互独立；若 `homes.json` 无效或缓存身份不符，启动失败时保留 `transport: "homes"` 并提示检查 Homes 地址、设备令牌和数据库，不回退旧模式。

`send` 需要本机唯一的 `key`，相同键和内容重试返回原信。Homes 模式下固定信箱普通信沿用原 `key`（形似 64 位十六进制散列值的键除外，会再次散列避免与主题信或步骤键冲突），主题信按主题与 `key` 散列生成提交键，步骤按原信 ID 与动作散列；服务端统一生成 `<device>/<key>`。`list` 读取本地视图，`respond` 提交回信或交接步骤。`received` 是信箱自动发的设备回执，不表示代理读过；若被服务端拒绝，Homes 模式将其原信 ID 记入 `refused_receipts` 避免每轮重复提交，被永久拒绝的临时信件或步骤经 `onRejected` 从内存视图撤回。

开启提醒时，服务端定期检查变化，合并为不带信件内容的提示，以会话和变化集合生成请求 ID，通过 `SessionControl` 投给会话：

- **双重权限检查**：由于获取 `SessionControl` 会启动会话工作进程，投递前先核查单人实例与私人会话权限（防止已共享会话被反复启动或保活），启动进程后、实际发送提醒前再次核查权限。
- **单次超时与独立退避**：单次提醒投递最多等待 30 秒；失败后按会话独立退避（从 6 秒递增至 5 分钟），与自动建会话退避相互独立，不阻塞其他会话。所有者修改路由设置后立即重置退避；进展无变化时请求 ID 不变，重试不会重复提醒。

交接按发送设备与引用关系重建，不按到达顺序或时钟排序。`letter` 始终指向原信，`ready` 引用原信，`release` 引用本次 `ready`，`take` 或 `return` 引用本次 `release`。接收方放行后复核失败可退回，原设备收到 `returned` 后才可恢复。退回和确认接管互斥。收件方只能在准备前拒绝，发件方只能在放行前取消。每一步要求填写核对清单，插件无法证明清单真实，也无法阻止其他工具继续修改文件。原机放行后若收不到确认，保持停写并人工核对对方状态。不要用新的幂等键重复发起同一交接。

### 会话卡片与跨设备任务

功能边界、安全前提与使用限制见 [跨设备任务与会话卡片](tasks.md)。相关模块构成如下：

- **信箱第 3 版契约、工具与设置（`packages/courier/task-schema.ts`、`contract.ts`、`worker.ts`、`task-settings.tsx`、`settings.tsx`）**：`Inbox` 从 v2 演进到 v3（服务端注册保留 `accepts: { 2: {} }` 兼容旧页面和会话），在 `use` tick 新增 `spawn`、`followup`、`stop`、`tasks`，在 `manage` tick 新增 `taskAccess`、`taskPolicy`（仅人类所有者）。`task-schema.ts` 独立导出结构避免循环依赖；`task-settings.tsx` 挂载在“高级设置”折叠区内的“跨设备任务”下，关闭“按任务分信”或“新来信提醒”时会提示跨设备任务将停止并撤销本机授权。
- **会话原生卡片与投递（`cards-contract.ts`、`cards.tsx`、`card-access-contract.ts`、`card-access-worker.ts`、`card-access.ts`、`web.tsx`）**：定义 `CardRef`（`{ kind: "mail" | "task", id }`）、`Delivery` 聊天条目、`WorkEntry` 执行对话条目、`cardSubject`、静默写入接口 `CardWriter` 与只读远程接口 `Cards.get`；在 `web.tsx` 注册 `DeliveryBody`、`WorkBody` 及 `send`/`respond`/`spawn`/`followup`/`stop` 五个工具卡片。插件自定义条目的绘制数据与工具卡片引用字段只存编号引用，每次按当前私人会话与连接状态向服务端重新核权读取，权限失效或断线时卸载正文，旧版无引用记录提示未关联信件；常规工具调用输入输出、模型请求（含执行对话输入）与既有聊天条目仍可能包含原文。
- **任务账本（`task-book.ts`、`task-book-log.ts`）**：`new TaskBook(hub, changed, enabled)` 封装 `Hub<"tasks">` 与本地 `tasks.sqlite` 表（`task_policies`、`task_origins`、`task_workers`、`task_local`、`task_noticed`），挂接 `hub.beforePush` 在发送前拦截已撤权或失效记录；`suspend()` 幂等关闭全部仍有效的本机策略并静音旧发起会话通知。`WorkItem` 暴露 `started`、`confirmed`（`running.seq > 0`）、`fresh`（`Hub.live()`）与 `cancel`。`taskLimits` 定义单任务最多 4 轮、标题上限 80 字符、正文上限 24,000 UTF-16 码元、24 小时有效期、本机最多 20 个进行中发出任务、每次最多 20 个待启动请求、列表体积上限 256 KiB 与客户端 10 分钟设备间时钟容差（Homes 服务端 `task-protocol.mjs` 另行限制 `at` 不超前服务端超过 5 分钟）。会话绑定与授权仅存本机，网络事件不能创建或恢复绑定；被服务端明确拒收后的收尾使用不同的稳定幂等键；过长、为空或命中 `policy.sensitive` 的结果不发送也不静默截断。
- **专用隔离容器与原生子代理检查（`capsule.ts`、`work-switch.ts`）**：`createCapsule` 在根工作区新建独立私人会话，关闭上级内容继承，仅放行自身 Agent、以 `CodemodeKind` 构造的服务端容器标识和单个默认模型来源；`checkCapsule` 在每次提交和回传前验证隔离性、单人无邀请、未归档、工具名单为空与模型一致。`nativeSubagents` 在发起端（调用 `spawn`/`followup` 时检查发起会话位置）和接收端（检查 `capsulePlace` 根工作区）两端同时核对 Pi Roam 原生子代理开关。
- **任务执行端与宿主调度（`work-contract.ts`、`work-tasks.ts`、`work-guard.ts`、`work-worker.ts`、`task-host.ts`、`task-host-runtime.ts`、`server.ts`）**：
  - `Work`（`submit`/`stop`/`inspect`）与 `Reports`（`lease`/`report`，仅允许对应会话自身进程调用）实现服务端与容器进程协作；`work-tasks.ts` 串行逐轮投递，按 `SubmissionSettled` 精确读取本轮模型文本回答并统一作为 `result` 回传（不自动把普通文本拆判为 `question`），非 `result` 结局仅允许 `WORK_NOTICES` 中的固定安全文案，并由 `task-host.ts` 复核白名单与 `policy.sensitive`。
  - `TaskHost`（`task_rounds` 表）实现两步启动：先在并发名额（单机最多 2 个，含准备和等待确认中的轮次）、`fresh` 和容器检查满足时绑定容器、写入静默卡片并向服务端回报 `running`（`""`），待服务端确认 `confirmed && fresh` 后才首次 `submit`，防止已撤销设备或已停止任务凭旧缓存启动。`lease` 要求本轮已获 `confirmed`；已提交轮次离线仍可运行并每 30 秒经 `inspect` 核对（单轮上限 10 分钟），重启仅恢复已确认、已开始且未结算的轮次。建容器前先调用 `Executor.allowed()`：返回 `false` 表示本机明确不允许执行（如原生子代理已关闭），立即回报 `refused`，不重试也不新建容器；抛错表示暂时无法判断，与建容器时的临时故障一样退避重试，每轮最多 3 次。发起会话已归档时暂停通知，每 30 秒只复查会话状态而不启动会话，恢复后通知仍有效且会话仍有权查看时补投；实例还原备份期间无法确认会话是否存在，同样按暂停处理，不报告故障。确认会话已删除时停止通知，不转发给其他会话，重启后再核对一次。
  - `TaskDesk` 仅在服务端返回 `X-Homes-Tasks: 1` 或本机已存在 `tasks.sqlite` 时打开任务通道，不对旧版 Homes 服务产生任务请求。发起会话通知附带 `Delivery` 引用与固定非指令提醒，明确告知结果是对方模型所写资料，不得据以扩大权限。
