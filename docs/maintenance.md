# 实现与测试

## 组件与构建

仓库包含两个独立的 Pi Roam 插件、公共核心源码以及常驻 Homes 服务：

- `packages/chronicle`、`packages/courier`：各自声明 Pi Roam 1.12 的契约、设置页、服务端与工作进程。
- `packages/core`：内部公共源码目录，不是插件。`homes.ts` 定义 Homes 服务、两个插件与备份脚本共用的纯 TypeScript 类型（含 `tasks`、`retention` 通道及 `BackupSnapshot`）、路径常量（`homesPaths`）及北京时间换算函数 `archiveTime`；`hub.ts` 提供 Homes 客户端本地缓存与离线队列封装；`settings-ui.tsx` 与 `settings-ui.module.css` 提供两个插件设置页共用的状态行（`SyncLine`）、折叠区（`Fold`）与行内确认（`InlineConfirm`）组件；其余模块实现旧模式配置、加密分块、GitHub 传输、本地目录传输与通用策略。修改公共代码后须检查两个插件包与 Homes 服务。
- `services/homes`：独立运行的常驻 Homes 服务（`server.mjs`、`store.mjs`、`protocol.mjs` 及任务、永久收录模块）与可读 Markdown 备份脚本（`backup.mjs`）。运行环境、依赖、[离线激活](homes.md#永久收录的离线激活)、协议和备份规则见 [Homes 服务与备份](homes.md)。

`scripts/build.mjs` 把 `packages/core/` 中的公共源码（`.ts`、`.tsx` 与 `.css`，排除 `cli.ts`）复制到两个插件各自的 `core/`，改写相对路径，附上 `configuration.md` 和 `homes.md`，生成包含 `core/*.ts` 与 `core/*.tsx` 的 `tsconfig.json`、包清单和 `setup.mjs`。插件以 TypeScript 源码交付，Roam 负责加载。`setup.mjs` 由 esbuild 独立打包，只依赖 Node.js。源目录不能直接安装。

- `npm run check`：执行 TypeScript 类型检查、Biome 格式与规则检查（覆盖 `packages/`、`scripts/`、`services/`、`test/`）、插件构建，并对两个构建目录分别运行 `pi-roam plugin check`。
- `npm test`：覆盖采集、权限、加密、索引、编年史浏览与收录管理、Homes 服务与备份、离线队列、水位防分叉、交接、任务账本、隔离容器、任务执行与调度、任务恢复命令、GitHub 模拟响应与端到端流程。测试仅使用回环地址、临时目录、虚构数据、脚本模型与受控 `testHarness`，不调用真实外部服务或模型。每个端到端测试文件会启动多个 Roam 实例，争用 CPU 时容易超时，因此测试文件逐个运行。
- `npm run test:page`：运行 `test/` 下全部 `*.page.mjs` 页面测试，通过临时 Chrome 和手机视口验证两个插件共装时的设置入口、未配置状态、Homes 在线/队列视图、重载后的启用状态、原生聊天页中的信使工具卡与来信卡片、跨设备任务与自动交接设置、发起卡片取消入口，以及编年史的日期分组、单分支阅读、接续回看与收录设置。CI（`.github/workflows/check.yml`）在独立并行的 `page` 任务中运行 `npm run test:page`。Windows 上测试不加载 SSH，`test/links.mjs` 只给测试和插件检查进程提供目录联接。
- `npm run packages`：先运行检查，再执行 `npm pack`。验证包时，把两个压缩包中 `package/` 下的内容分别解压到同一临时目录中的 `chronicle/` 和 `courier/`，将 `HOMES_PACKED_DIR` 指向临时目录再执行 `npm test`。端到端测试会加载解压的插件。版本号取自各包的 `plugin.json`。发布前核对包内容、版本和目标仓库；本地打包产物用于验证，不是从 npm 下载的正式包。这些脚本都不发布。

## 发布

两个插件沿用独立的 PR 检查（`.github/workflows/check.yml`）与发版工作流（`.github/workflows/publish.yml`）。

根目录的 `package.json` 是开发用私有包，不设发布版本。两个插件各自以 `plugin.json` 为版本来源。发版前同步更新目标插件版本、根目录和插件 README 中的安装命令、[配置脚本下载示例](configuration.md)及[更新记录](../CHANGELOG.md)。

合并后，在通过检查的提交上为对应插件创建 GitHub Release。两个插件一起交付时也要分别创建 Release，例如 `chronicle-v0.4.0` 和 `courier-v0.4.0`。两个包在 npm 上各自授权同一仓库的 `publish.yml` 使用可信发布。工作流核对标签与 `plugin.json` 版本号、构建并测试两个包，只发布标签对应的压缩包并附带来源证明。发布后核对 npm 的 `latest` 和安装包。发布插件不会部署 Homes 服务或备份脚本。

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
- **信使与编年史的接续能力**：
  - `supportsContinuity?()` 以 `/v1/devices` 返回的 `X-Homes-Continuity: 1` 为准。两插件各自在 `hub_continuity` 记录按接续协议处理到的位置。信使逐页更新该位置，编年史只在最后一页更新并替换服务端返回的关系集合。`Hub.continuations?.()` 只在编年史提供，本机禁录立即移除涉及该会话的关系，不能等服务端收到禁录才隐藏。
  - 信使在 `hub_registrations` 保存最近收到的登记版本。`handoffRevision?(peer)` 返回双方相同的 65 位不透明字符串，离线和重启时可沿用上次取得的值。没有对应记录或 Hub 已关闭时返回 `undefined`，只能全关。页面使用的 `handoffAccess.revision` 还包含本机策略和开关状态，不能拿它直接作为网络事件的 `revision`。开启或保留任何方向时必须核对页面确认时的版本，不能用刚刷新到的版本替换。`Hub.publish` 在入队前校验，重试保留原值。
  - `courier` 的 `handoffPolicy` 在拉取前发送，信件和步骤在拉取后核对。需要接续能力的记录在服务端暂不支持时保留在队列中，不调用 `beforePush`，也不阻塞普通信件。恢复后按原策略重新核对，只撤销接收时保留发送方向。尚未同步的撤权不代表对端已经失去权限。
  - `server.ts` 将私人会话查询传给 `Mailbox`。每次上传自动交接原信或 `ready`、`release`、`take` 前，`HomesPost` 通过 `Hub.confirmPush` 异步复核原绑定会话。抛错或 30 秒内没有结果时保留待发项，下一轮重查。查询结束后再核对 `live()`，通过后还要同步执行 `beforePush`，避免沿用等待期间已失效的授权。普通信、手动交接、策略和收尾步骤不做这项私人会话查询。
  - `HomesPost` 通过 `beforePush` 复核本机授权。`courier` 回调抛错表示暂时无法判断，保留记录到下一轮；明确返回 `false` 则移除该项，以状态 `0` 通知 `onRejected`。已被更新策略取代的非全关策略直接移除，全关策略不受回调影响。移除被拦截的交接策略和执行拒收回调在同一事务内完成，回调失败则保留原策略。客户端按 `seq` 处理服务端代写的全关事件，不能把本机设备名当作本机主动授权的证明。协议条件见[载荷上限与业务校验](homes.md#载荷上限与业务校验)。
- **任务通道扩展能力**：
  - `supportsTasks?(): boolean`：仅在 `/v1/devices` 成功响应携带 `X-Homes-Tasks: 1` 时为真。
  - `live?(): boolean`：当前进程已完成至少一次完整拉取（`more = false`），且最近一轮未失败、未暂停、未关闭、距上次完整拉取不超过 90 秒时为真；缺少该方法时任务账本按不可启动处理（fail-closed）。
  - `beforePush?(update): boolean`：`courier`、`tasks` 和 `retention` 都在上传前调用。任务通道按以下规则处理。待发 `policy` 优先按序上传，被更新策略取代的过时开启策略会被拦下；发送 `dispatch`/`followup`/`running`/`result`/`question`/`failed` 前先核对本地双方策略再调用 `beforePush`；`stop`/`stopped`/`refused` 与全关 `policy` 始终放行。被拦下的记录从 `hub_updates` 安全删除（不写入 `hub_rejected`），并以 `status = 0` 调用 `onRejected` 撤回临时视图，不阻塞其余队列。
- `Hub<C>.db` 是该通道独立的 `DatabaseSync` 实例（普通通道文件位于 `dir/homes.sqlite`，权限 `0600`，`synchronous=FULL`、`secure_delete=ON`），供缓存队列（`hub_updates`）、状态与水位（`hub_state`）、拒绝记录（`hub_rejected`）、权限配置与主题映射共用。不兼容带历史记录但缺少位置标识的旧内部测试库，遇到时直接安全拒绝。
- `start(consume, signal)` 在开始联网前先分批同步回放本地缓存，再异步连接服务端；`consume` 只同步更新本地内存视图，不在其中发信。
- `publish(input, commit)` 在同一事务中原子完成首次入队（`seq = 0`）与 `commit`，消费函数同步收到本机 `seq = 0` 的更新，并由 Hub 自动安排异步发送；同键同内容重试直接返回原记录且不再执行 `commit`。重放和服务端拉回同 `id` 记录时均须保持幂等。
- **自动唤醒与手动同步**：`hub.wake()` 触发同步但保留过去的拒收提示；`hub.sync()` 只用于“立即同步”，会清除 `hub_rejected` 中的提示。两个插件分别处理自己的普通通道和已初始化的独立通道。编年史还会检查是否可以打开永久标记缓存并唤醒调度。两种调用都不清空队列、撤销禁录或解除历史分叉暂停。
- **水位证明与持久暂停**：
  - 每个通道持久化见过的最大 `seq + anchor`，包括已送达的 `POST` 回执。该水位可以高于已读游标，幂等重试返回的较小序号不能覆盖它。所有同步频道按[认证、水位与协议头](homes.md#认证水位与协议头)发送和核对 `X-Homes-Checkpoint`。
  - 收到确证的 `409 history_changed` 或检测到水位回退时，保留队列并持久暂停对应通道。重启、换令牌或“立即同步”均不能解除暂停。
- **队列与协议错误处理**：
  - Hub 仅把具备 `X-Homes-Protocol: 1`、一致回传 `X-Homes-Checkpoint` 且状态码与错误码相符的 `400 invalid`、`403 forbidden`、`409 conflict`、`409 forgotten` 作为永久拒绝处理：普通记录移出 `hub_updates`、记入 `hub_rejected` 并经 `onRejected(item, status)` 撤回 `seq = 0` 临时视图（`409 forgotten` 直接移除该页不报错）。被拒记录重启后不回放，同一 `key` 可重新入队。
  - 交接步骤须收到 `seq > 0` 的同 `id` 更新才算得到确认。对要求接续能力的信使事件，若拒收响应缺少 `X-Homes-Continuity: 1`，Hub 暂缓该项，不据此永久拒收。带 `parent` 的归档页遇到 `400 invalid` 时则先去掉分叉位置重试正文。
  - 未确认的 `forget` 优先于拉取和普通记录发送；若被服务端拒绝，本机仍保持禁录生效且保留在队列中不移出，当轮跳过以免阻塞其他记录，后续同步自动重试。
  - `428 checkpoint_required` 视为临时代理错误，优先于业务响应语义：保留待发送队列并退避重试，既不触发持久暂停也不解除暂停。反向代理返回的 `400`/`403`/`409`/`413`（无 `X-Homes-Protocol: 1`、HTML 错误页、错误码不匹配或未一致回传水位头）以及所有 `413` 响应一律保护队列并退避重试，不丢弃待发送记录。`401` 保留队列并报错；`429`、断线或 `5xx` 保留队列并按指数退避（上限 60 秒）重试。错误和日志禁止包含令牌或其他秘密。
- `afterPull` 在拉取完成后运行，负责生成设备回执（如信使的 `received`）。离线时 `devices()` 保留上次设备列表但全部显示为离线。`close()` 释放网络连接与数据库资源。

两插件的设置契约 `Overview` 包含可选字段 `transport?: "homes" | "github" | "folder"` 和 `devices?: { device: string; online: boolean; lastSeen: number }[]`。Homes 模式返回 `transport: "homes"` 及 `hub.devices()` 最近取得的设备名单。旧模式不要求填充这两个字段。

`packages/core/sync-status.ts` 统一计算设置页的刷新间隔、同步延迟与在线状态。同步或补录期间每 3 秒刷新，其余时间仅 Homes 模式每 30 秒刷新。`settings-ui.tsx` 的 `useSyncPolling` 在页面隐藏时暂停，恢复可见时立即检查，读写未完成时跳过本轮。状态读取失败、同步出错、距上次同步满 2 分钟或本机未显示在线时，设备状态显示未知。此处的时间只影响界面，不替代 `Hub.live()` 的时效检查。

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

### 分支来源与原文查询

- `Feed` v3 的 `append` 可随采集批次上报 `parent: { conversation, entry }`。服务端仍接受 v2。`capture.ts` 从 Durable 取得父对话和分叉编号，`library.ts` 将位置随页面保存。父对话的条目仍按自身的授权范围采集，不能根据分叉编号推算正文。旧页不重写，但同一对话后来收到的有效来源可以用于追溯。
- `Archive` v4 的 `query.path({ device, session, conversation, entry, limit? })` 沿用 `search`、`read` 的检索授权。只取该设备、会话、分支在 `entry` 及以前的原文，先取最近的部分，再按先后顺序返回。默认 20 条，最多 30 条。要读更早的消息，保留设备和会话，改用 `earlier` 中的 `conversation` 和 `entry`。`complete` 表示能否追溯到分支起点，不代表没有下一页或每条消息都已收录。没有可读消息时返回 `{ messages: [], complete: false }`。
- `lineage.ts` 按分叉编号逐级截断父对话，最多追溯 512 段。根对话编号为 `1`，分叉编号 `0` 表示没有继承的消息。无法确定唯一来源时停止追溯，成环时只保留起始对话。缺失的来源不按时间、标题或相邻编号推断。

### 活动时间与本机判定

- `capture.ts` 通过独立于正文采集的 `ActivityFeed` v1 上报时间摘要。旧工作进程仍能提交档案，缺少活动摘要时不能仅凭已收录消息的时间判断到期。`from` 和 `report` 都按本机工作进程身份、成员、归档授权和“仅新消息”起点复核。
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
- 调度分批查 `Things.archivedOf`，复查缺失项，查询前后核对 `restoring`。Pi 还原备份时暂缓核实和移除，即使已有通知也保留档案。确认原会话不存在后，按最近的通知接收时间判断；只有已完成扫描、能证明当时未到期且没有永久记录，才调用 `Library.forget`。执行前再次检查永久状态和通道就绪情况。服务不支持永久收录或任一 Homes 通道未就绪时暂缓自动移除；旧密文和目录模式按本机状态处理。
- 收到删除通知后，若在非还原期两次查到原会话仍存在（含已归档），两次相隔至少 10 分钟，期间没有查到会话缺失，也没有收到新通知，`Retention.returned` 会清除旧通知、尚未执行的自动移除及待核实的结论。活动游标重置为 `-1`，待会话可读取时从授权起点复查，永久收录和已执行的禁录不受影响。若未观察到还原，又漏收再次删除的通知，就无法识别这次变化，仍可能执行旧的移除决定。
- 无法确定删除时是否已到期的档案保留给所有者决定。`RetentionRunner.pending` 含待核实的删除通知和未决档案，不计入发送队列。`Overview.pending` 合计归档与标记通道的待发项。手动或自动禁录都走原 `forget` 路径，清除本机单独授权、采集状态和收录记录，禁止再次补录，不调用 Pi 删除接口。

### 左侧栏阅读与管理

- **契约与权限**：`packages/chronicle/page-kind.ts` 的 `Browse` v2 由 `web.tsx` 注册到原生 `main` 视图，服务端保留 `accepts: { 1: {} }`。`view` 仅供浏览，`curate` 才授予 `keep`、`remove`。两者都限人类管理员，服务端再用 `gate` 限制到实例所有者。全局设置的 `Archive` v4 保留 `accepts: { 2: {}, 3: {} }`。v3 在 `manage` 下提供 `retention`、`setRetention` 和 `locate`，v4 在 `query` 下提供 `path`，不向代理开放 `Browse`。
- **设置页核对本机会话**：`locate({ session })` 仅供实例所有者核对本机工作区，不查档案。`TargetNames` 不含已归档会话，设置页查不到名称时只对当前输入或展开的会话调用 `locate`。`active` 和 `archived` 可进入禁录确认，`other` 表示非会话工作区，`missing` 表示未查到。还原备份期间、查询失败或超时按 `unknown` 处理，可重新核对。查不到或无法核实都不能作为删除依据。
- **管理操作**：`RetentionOwner` 根据实例、设备、会话、设置、权限、可见消息版本、游标、收录及同步状态计算详情版本。列表版本不能用于写入。提交时重新核对来源、所有者和版本，不按标题或会话号单独定位。过期返回 `stale`，档案不存在返回 `missing`，远端来源拒绝写入。设置写入另核对天数版本。`forget` 独立复核权限和本机来源，不沿用页面的核对结果。已有本机档案时不要求原会话仍在；否则须重新确认本机会话为 `active` 或 `archived`，远端同号档案不能证明本机来源。
- **查询索引与服务（`index.ts`、`library.ts`、`server.ts`）**：
  - `sessions({ device?, query?, before?, limit? }) -> { ready, devices, sessions, more }`：按最近消息时间 `at` 降序及稳定键分页，`before` 取上一页末项的 `SessionCursor`；非空 `query` 做全文或标题匹配并给出 `preview` 与可选最新命中 `match`；`devices` 列出所有有档案的设备。
  - `messages({ device, session, direction: "older" | "newer" | "around", cursor?, limit? }) -> { ready, title?, messages, hasBefore, hasAfter, retention? }`：按 `(entry, conversation)` 升序输出，严格按 `(device, session)` 归组（不按标题或单独 `session` 合并，不混入子代理旁支）。`ready: false` 仅表示未初始化不可用，无权访问由 `gate` 另行拒绝。单次上限 50 条、预算约 320 KiB，超长消息至少返回一条完整原文。
  - `branch` 在 `messages` 的参数中另指定 `conversation`，只显示该分支。返回值多出 `path`（各级对话及其截止编号）和 `complete`。定位编号本身不必有消息，阅读页可按交接边界跳转，不会把边界之后的消息误作交接前文。
  - 单分支阅读时，`page-reader.tsx` 的 `reread` 在刷新时重读已显示的整个范围，重新计算两端的翻页边界。翻页时若 `path` 或 `complete` 改变，也要重读，不能拼接不同路径的页面。重读期间路径再次变化则等下次刷新。当前可见消息仍在时保留阅读位置，否则定位到原编号附近。
  - `connections({ device?, session? })` 返回 `{ links }`，按接手时间倒序，按原信编号去重，最多 200 条，区别于 [Homes 服务返回的近期关系](homes.md)。`connections.ts` 逐项确认来源分支在发起位置及以前有档案，接手分支也有档案。接手位置本身可能没有正文。列表按目标设备和会话显示最近一次来源，`connections-view.tsx` 在正文中按条目编号标记对应边界。
- **页面组件（`page.tsx`、`page-list.tsx`、`page-reader.tsx`、`page-retention.tsx`、`page-shared.tsx`）**：会话列表按本地日期分组。会话地址包含设备、会话和可选消息游标，单分支地址在会话后使用 `branch`、对话编号和可选定位编号。地址不含标题、正文或关键词；筛选条件保存在页面槽位中，不写入浏览器持久化存储。非所有者访问时只显示无权说明。阅读页仅为可管理的本机档案提供页内确认，已永久收录的档案仍可删除。

## 信使

固定信箱模式下每台设备绑定一个主代理会话；开启按任务分信后，每个主题对应一个本机会话（按上述 `personal.ts` 规则检查单人私人权限与祖先工作区邀请）。Homes 模式通过 `HomesPost` 封装 `Hub<"courier">`，旧模式通过 `SignedPost` 封装 `Journal`，两者共用权限与路由检查，数据库相互独立；若 `homes.json` 无效或缓存身份不符，启动失败时保留 `transport: "homes"` 并提示检查 Homes 地址、设备令牌和数据库，不回退旧模式。

`send` 与 `handoff` 共用幂等键。`key` 在本机同一主题内唯一，固定信箱则在本机唯一。重试应沿用相同的键和内容，不能用同一个键把手动交接改成自动交接。Homes 模式下固定信箱普通信沿用原 `key`（形似 64 位十六进制散列值的键除外，会再次散列避免与主题信或步骤键冲突），主题信按主题与 `key` 散列生成提交键，步骤按原信 ID 与动作散列；服务端统一生成 `<device>/<key>`。`list` 读取本地视图，`respond` 提交回信或交接步骤。`received` 是信箱自动发的设备回执，不表示代理读过；若被服务端拒绝，Homes 模式将其原信 ID 记入 `refused_receipts` 避免每轮重复提交，被永久拒绝的临时信件或步骤经 `onRejected` 从内存视图撤回。

### 信件卡片与闲时提醒

`server.ts` 每 3 秒检查一次投递队列。`notice.ts` 的 `Reminders` 最多并行处理 4 个会话，每个会话每轮最多写入 20 张主卡片、提交一条模型输入。卡片和提醒分别记录送达状态。`CardWriter.show` 只写卡片，不运行模型。普通提醒可以合并，自动交接逐封处理。请求 ID 由会话和排序后的进展编号生成，同一批重试不重复投递。

- **升级时的旧信基线**：本地回放后、开始投递前，`Mailbox.baseline()` 在同一事务中记录投递基线和 `noticed` 中的 `("baseline", "arrived")` 标记，重启不重复处理。从 0.2.2 跳版升级与从 0.3.0 升级采用相同的主卡基线，不依赖旧库是否已有 `card_baseline`。已核实的本机来信只要有空回执 `received` 以外的步骤，就把原信的 `arrived` 记为已处理，不补主卡，也不因原信新建主题会话。尚未提醒的放行、取消等步骤仍单独投递。只有空回执的信件不算已处理。首次使用卡片、没有旧基线时，若提醒已关闭，则把当前投递目标已有的进展记为已处理。
- **会话与权限**：获取会话进程上的对象可能启动进程。`card-access.ts` 在获取前及写入前复核权限。固定信箱绑定的非私人会话只允许单人实例投递文字提醒，不写卡片。
- **空闲检查**：`IdleWriter.probe` 只在主对话没有运行中或排队的输入时返回对话和末条记录编号。服务端复核信件进展、绑定和权限后，`IdleWriter.remind` 在提交事务内再次核对编号和空闲状态；有变化就留到下轮处理，不插入当前回合。跨设备任务的结果通知另走 `SessionControl`。
- **自动交接**：原信确认后无需等待本机空回执。即使普通信同步正常，`Mailbox.canCheckHandoff()` 仍须核对同步时效、服务端接续能力、单人实例、按任务分信和新来信提醒。暂缺能力头或实例暂时变为多人时，原信、就绪和放行的自动提醒暂缓，不记为已送达。恢复后再用 `Mailbox.automatic` 核对授权与绑定。已撤权或过期的提醒不再投递，也不改发普通查信提示。
- **断线后的复核**：轮到本机处理，但代理调用 `handoffStatus` 时因同步中断或暂时无法核权只能得到 `wait`，或调用 `respond` 提交 `ready`、`release`、`take` 时因断线受阻，`handoff_rechecks` 按原信记录会话、预期步骤 `next`、轮次 `round` 和待提醒状态 `pending`。等待对方、本机步骤待确认、已知授权失效或参数不合法时不登记。信箱内部查询 `#status` 不触发登记。
- **未提交的步骤**：`server.ts` 的 `point` 只在发起新交接时直接拒绝同步过期的请求。推进已有交接时仍核对私人会话、身份和主对话，再由 `Mailbox.respond` 判断当前是否轮到本机提交该步骤。若仅因连接中断而受阻，校验通过后登记复核并返回“此步骤未提交”，不把该步骤加入待发队列。恢复后由代理重新核对、提交，不自动重放。
- **受阻登记取代原提醒**：`HandoffBook.interrupted` 在同一事务中登记受阻并删除待投递的接续提醒。`superseded` 按原信和本机下一步排除对应的旧提醒。原提醒可能已写入会话但尚未记下送达，因此复核提醒不与原提醒合并，而用 `原信编号:recheck:轮次` 生成独立的幂等键。每次受阻都增加 `round`，旧轮次的投递结果不能清除新登记。
- **恢复后去重**：恢复后只在原会话仍获授权且绑定有效、仍轮到本机执行登记的同一步骤时补一次提醒。若主卡片尚未写入，先显示主卡片。投递成功只清除对应轮次的待提醒标记，撤权、换绑或步骤过期后不补发。
- **可靠答复取消补唤醒**：代理核对后得到可靠答复时，`HandoffBook.answered` 清除待复核标记。若答复为 `continue`，在同一事务中记为 `resumed` 并删除 `handoff_continuations` 中尚未投递的接续提醒，随后断线也不再为这封信登记。信箱内部查询不消耗提醒。
- **提醒内容**：自动交接的固定提示只带经过格式检查的原信编号，不含标题、清单或正文。接收方迟获接管确认时优先投递接续提醒；发送方收到接管确认不唤醒模型。拒绝、取消、退回按普通进展提醒。插件提醒不是用户输入，平台压缩也不会把它变成用户授权。
- **超时与重试**：单次投递限时 30 秒，异常后按会话独立退避（从 6 秒递增至 5 分钟），与自动建会话退避相互独立。所有者修改路由设置后原等待时间失效。

### 手动交接与自动交接

`packages/courier/contract.ts` 中的 `Inbox` 逐版演进到 v4。`server.ts` 注册 `accepts: { 2: {}, 3: {} }`，旧页面和会话仍可按原契约访问。`send({ kind: "handoff", … })` 始终发起手动交接。自动交接只能由主代理在原会话按用户本轮明确要求调用 `handoff({ key, to, title?, text, checklist })` 发起。两者都返回 `Letter`，都用 `respond` 提交步骤。

`letter` 始终指向原信，`ready` 引用原信，`release` 引用本次 `ready`，`take` 或 `return` 引用本次 `release`。原信及 `ready`、`release`、`take` 都要求填写五项清单。接收方在就绪前可拒绝，发送方在放行前可取消。放行后接收方只能接管或退回，两者互斥。发送方须停写，收到 `returned` 才可恢复。插件无法证明清单真实，也无法阻止其他工具继续写入。

#### 授权与会话绑定

- `manage` 的 `handoffAccess` 和 `handoffPolicy` 仅供实例所有者调用，复用 `task-schema.ts` 的 `TaskAccess` 和 `PeerPolicy` 数据结构。`send`、`receive` 是本机选择，`canSend`、`canReceive` 表示双方已匹配。保存时校验本机 `revision`。交接使用 `courier` 通道和 `homes.sqlite`，与 `tasks` 的策略、队列和会话绑定相互独立。
- `handoff-book.ts` 的 `HandoffBook` 在 `handoff_policies` 保存本机选择，按每对设备的方向和最大服务端 `seq` 重建已确认的 `handoffPolicy`。本机记录必须与已确认的本机策略一致，双方策略还须同时匹配当前登记版本，仅靠网络回放不能开启授权。只有 `Hub.supportsContinuity?.() === true`、单人实例已开启按任务分信和提醒、对端仍受信且双方方向匹配时，才能取得 `permit`。其中 `consent` 是发送方策略编号，`grant` 是接收方策略编号。两项策略都须先于原信确认。任一编号变化后旧信不能再推进，也不能转作手动交接。
- `handoff_unsettled` 记录本机尚未确认、至少一个方向开放的最新策略编号。如果实例变为多人等原因使本机不再允许该策略，或服务端拒收时仍是本机当前策略，`HandoffBook` 补交全关；登记版本不符的 `403` 由服务端撤销。重启完整回放后，既未确认又不在队列中的当前策略也补交全关，避免删除队列项后、收到拒收通知前退出导致撤权丢失。
- `handoff_bindings` 将自动交接信绑定到本机的具体会话。发信时与原信一起写入；收信时使用主题已绑定的会话，或首次自动建立的会话。手动改绑会将已有自动交接信的绑定置空，换回原会话也不恢复。`server.ts` 另行检查私人会话、任务容器、授权是否在异步操作期间发生变化。能查信不等于能自动推进。
- `handoff-worker.ts` 只允许本机服务端通过 `HandoffPoint` 读取当前主对话编号和最后一条记录的编号。发起时从末尾最多检查 128 条，要求最近可辨认的输入来自真人。平台压缩摘要 `CompactionEntry` 虽使用 `user` 角色，但不改变最近输入的作者，核验时跳过摘要。遇到 `ResetEntry` 即停止，即使重置没有正文也不回查重置前的输入。找不到真人输入，或最近的输入来自插件、其他代理或子代理时，拒绝发起。作者检查不能证明用户要求交接，也不能证明工作授权。发起和接手的 `point` 由服务端结合调用会话生成，只有自动交接的原信和 `take` 携带位置。放行时还要核对仍在原主对话且当前位置不早于发信位置。

#### 上传前停止交接

`Mailbox` 的 `holder` 只用 `#assigned` 确认原信仍属于哪个会话，不以当前授权或在线状态筛选。其他成员加入实例后，自动交接授权会失效，但 `confirmPush` 仍须查询原会话的私人资格。实例已有其他成员（即使只是其他项目的只读访客），或原会话已共享、归档或删除，都不符合私人会话条件。能进入原会话的有效邀请链接即使尚未使用，也算共享。查询通过后，`beforePush` 再同步检查成员人数、授权和主题进度，防止查询结束后才有人加入。

若私人会话查询明确返回 `false`，或查询通过后同步检查发现实例不再是单人实例，`HomesPost.stop` 先在同一事务中执行 `HandoffBook.block` 并写入 `handoff_stopped`，再由 Hub 移除待发项并以状态 `0` 通知 `onRejected`。`block` 留下空绑定，清除 `handoff_continuations` 和该信的待复核标记。重新收信时不会覆盖空绑定，重启、恢复私人使用或重新授权都不能恢复这次自动交接。

`handoff_stopped` 按原信编号保留停止记录，`shown` 只控制提示。“立即同步”清除提示，不删除停止记录，也不允许原键重发。停止本机上传不能撤回在途请求。若之后收到服务端确认，仍按确认显示进展；即使确认本机已接手也不自动接续。原会话恢复私人使用后，双方应先核对进展，按当前步骤拒绝、取消或退回；需要重新发起时使用新键。

#### 卡片取消入口

`card-cancel.ts` 注册独立的 `CancelHandoff`，只允许单人实例的所有者从发起自动交接的原私人会话申请取消。`check` 按原信编号和状态返回确认版本、等待确认的 `pending` 或不可用的 `null`。`cancel` 再次核对私人会话、绑定、授权、同步时效、原信及最新待发步骤。即使页面还显示 `ready`，放行已入队也不能取消。页面不能指定动作或理由，服务端只提交固定文案的 `cancel` 步骤。入队不等于已取消，`Cards.get` 仍为只读。

#### 进度核对与接手确认

`homes-post.ts` 按服务端序号、设备身份和步骤引用还原进度。`latest` 包含待确认的本机步骤，用于防止重复提交；对外返回的自动交接进度只计已确认的步骤。`mailbox.ts` 在推进前检查主题是否已有其他交接及最近的接管方。本机未必能看到多台设备之间的全部交接，不能仅靠本地记录判定最终顺序。

主代理用 `handoff-status`（Code Mode 名为 `posvdm__courier__inbox__handoff_status`，RPC 为 `handoffStatus`）按原信 `id` 查询。返回的 `automatic` 表示当前会话能否通过自动交接授权检查，不代表已轮到本机操作。必须同时核对 `next`：

| `next` | 本机应做的事 |
| --- | --- |
| `ready` | 接收方核对来源、清单和本地工作，确认就绪。 |
| `release` | 发送方确认已停写、保存并交付工作，再放行。 |
| `take` | 接收方按最新放行信息复核，再提交接管。 |
| `continue` | 接收方已获接管确认，可接续讨论。写入及对外操作仍需独立核实用户授权。 |
| `wait` | 结束本轮，不轮询。离线、步骤待确认、授权失效或尚未轮到本机都可能返回此值。 |
| `manual` / `closed` | 手动交接等待用户指示；已结束的交接不再推进。 |

`source` 仅在授权、绑定、主题进度和同步状态通过核对时返回，含发送设备、会话、对话和条目编号，不含历史正文，也不授予档案检索权限。

自动交接的 `take` 与 `handoff_continuations` 中的待确认记录一同入队。`Mailbox.waitForTake` 最多等待 50 个 100 毫秒间隔，只查本机缓存。`finishTake` 再次核权，确认可继续才把 `taken` 返回给模型并清除记录。超时不代表已接手。`pendingContinuation` 只列出工具已结束、之后仍获授权且状态为 `continue` 的待提醒信件；`continued` 清除对应记录。

### 会话卡片与跨设备任务

功能边界、安全前提与使用限制见 [跨设备任务与会话卡片](tasks.md)。相关模块构成如下：

- **任务工具与设置（`packages/courier/task-schema.ts`、`contract.ts`、`worker.ts`、`task-settings.tsx`、`settings.tsx`）**：`Inbox` 从 v3 起在 `use` tick 提供 `spawn`、`followup`、`stop`、`tasks`，在 `manage` tick 提供 `taskAccess`、`taskPolicy`（仅人类所有者）。`task-schema.ts` 独立导出结构避免循环依赖；`task-settings.tsx` 的 `PeerSettings` 按 `purpose` 分别调用任务或交接的管理接口，两组各自读取和确认授权。交接文案在 `handoff-settings.ts`。关闭“按任务分信”或“新来信提醒”时，设置页提示两项功能都会中断并撤销本机授权。
- **会话原生卡片与投递（`cards-contract.ts`、`cards.tsx`、`card-access-contract.ts`、`card-access-worker.ts`、`card-access.ts`、`web.tsx`）**：`web.tsx` 注册 `DeliveryBody`、`WorkBody` 和 `cardTools` 中的工具卡片。`send`、`handoff` 和收件条目显示主卡片。交接的后续 `Delivery` 条目带 `update: true`，只绘制进度提示；`respond` 须先查原信，确认为交接后只显示提示并停止轮询。`update` 不进入 `Cards.get` 或 `CardWriter.show` 的 v1 参数，二者的信件和任务引用仍为 `{ kind, id }`。正文按当前私人会话权限重新读取，权限失效或断线时卸载。卡片收起不会抹除常规工具调用、模型请求或聊天记录中已有的文字。
- **任务账本（`task-book.ts`、`task-book-log.ts`）**：`new TaskBook(hub, changed, enabled)` 封装 `Hub<"tasks">` 与本地 `tasks.sqlite` 表（`task_policies`、`task_origins`、`task_workers`、`task_local`、`task_noticed`），挂接 `hub.beforePush` 在发送前拦截已撤权或失效记录；`suspend()` 幂等关闭全部仍有效的本机策略并静音旧发起会话通知。`WorkItem` 暴露 `started`、`confirmed`（`running.seq > 0`）、`fresh`（`Hub.live()`）与 `cancel`。`taskLimits` 定义单任务最多 4 轮、标题上限 80 字符、正文上限 24,000 UTF-16 码元、24 小时有效期、本机最多 20 个进行中发出任务、每次最多 20 个待启动请求、列表体积上限 256 KiB 与客户端 10 分钟设备间时钟容差（Homes 服务端 `task-protocol.mjs` 另行限制 `at` 不超前服务端超过 5 分钟）。会话绑定与授权仅存本机，网络事件不能创建或恢复绑定；被服务端明确拒收后的收尾使用不同的稳定幂等键；过长、为空或命中 `policy.sensitive` 的结果不发送也不静默截断。
- **专用隔离容器与原生子代理检查（`capsule.ts`、`work-switch.ts`）**：`createCapsule` 在根工作区新建独立私人会话，关闭上级内容继承，仅放行自身 Agent、以 `CodemodeKind` 构造的服务端容器标识和单个默认模型来源；`checkCapsule` 在每次提交和回传前验证隔离性、单人无邀请、未归档、工具名单为空与模型一致。`nativeSubagents` 在发起端（调用 `spawn`/`followup` 时检查发起会话位置）和接收端（检查 `capsulePlace` 根工作区）两端同时核对 Pi Roam 原生子代理开关。
- **任务执行端与宿主调度（`work-contract.ts`、`work-tasks.ts`、`work-guard.ts`、`work-worker.ts`、`task-host.ts`、`task-host-runtime.ts`、`server.ts`）**：
  - `Work`（`submit`/`stop`/`inspect`）与 `Reports`（`lease`/`report`，仅允许对应会话自身进程调用）实现服务端与容器进程协作；`work-tasks.ts` 串行逐轮投递，按 `SubmissionSettled` 精确读取本轮模型文本回答并统一作为 `result` 回传（不自动把普通文本拆判为 `question`），非 `result` 结局仅允许 `WORK_NOTICES` 中的固定安全文案，并由 `task-host.ts` 复核白名单与 `policy.sensitive`。
  - `TaskHost`（`task_rounds` 表）实现两步启动：先在并发名额（单机最多 2 个，含准备和等待确认中的轮次）、`fresh` 和容器检查满足时绑定容器、写入静默卡片并向服务端回报 `running`（`""`），待服务端确认 `confirmed && fresh` 后才首次 `submit`，防止已撤销设备或已停止任务凭旧缓存启动。`lease` 要求本轮已获 `confirmed`；已提交轮次离线仍可运行并每 30 秒经 `inspect` 核对（单轮上限 10 分钟），重启仅恢复已确认、已开始且未结算的轮次。建容器前先调用 `Executor.allowed()`：返回 `false` 表示本机明确不允许执行（如原生子代理已关闭），立即回报 `refused`，不重试也不新建容器；抛错表示暂时无法判断，与建容器时的临时故障一样退避重试，每轮最多 3 次。发起会话已归档时暂停通知，每 30 秒只复查会话状态而不启动会话，恢复后通知仍有效且会话仍有权查看时补投；实例还原备份期间无法确认会话是否存在，同样按暂停处理，不报告故障。确认会话已删除时停止通知，不转发给其他会话，重启后再核对一次。
  - `TaskDesk` 仅在服务端返回 `X-Homes-Tasks: 1` 或本机已存在 `tasks.sqlite` 时打开任务通道，不向未声明任务能力的服务发送任务请求。发起会话通知附带 `Delivery` 引用与固定非指令提醒，明确告知结果是对方模型所写资料，不得据以扩大权限。
