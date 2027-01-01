# 实现与测试

## 组件与构建

仓库包含两个独立的 Pi Roam 插件、公共核心源码以及常驻 Homes 服务：

- `packages/chronicle`、`packages/courier`：各自声明 Pi Roam 1.12 的契约、设置页、服务端与工作进程。
- `packages/core`：内部公共源码目录，不是插件。`homes.ts` 定义 Homes 服务、两个插件与备份脚本共用的纯 TypeScript 类型、路径常量（`homesPaths`）及北京时间换算函数 `archiveTime`；`hub.ts` 提供 Homes 客户端本地缓存与离线队列封装；`settings-ui.tsx` 与 `settings-ui.module.css` 提供两个插件设置页共用的状态行（`SyncLine`）、折叠区（`Fold`）与行内确认（`InlineConfirm`）组件；其余模块实现旧模式配置、加密分块、GitHub 传输、本地目录传输与通用策略。修改公共代码后须检查两个插件包与 Homes 服务。
- `services/homes`：独立运行的常驻 Homes 服务（`server.mjs`、`store.mjs`、`protocol.mjs`）和可读 Markdown 私有备份脚本（`backup.mjs`、`github.mjs`、`markdown.mjs`），运行环境为 Node.js 26.15.1 或更高版本。服务端与备份脚本依赖 Node.js 内置模块、`ws`（`8.23.2`）以及 `packages/core/` 中的共用 TypeScript 模块（`homes.ts`、`device.ts`、`remote.ts`）。协议与安全运维见 [Homes 服务与备份](homes.md)。备份推送通过 Git Trees API 分批内联写入文本内容（超大文件仍通过单文件 Blob 接口上传），减少写入请求次数。

`scripts/build.mjs` 把 `packages/core/` 中的公共源码（`.ts`、`.tsx` 与 `.css`，排除 `cli.ts`）复制到两个插件各自的 `core/`，改写相对路径，附上 `configuration.md` 和 `homes.md`，生成包含 `core/*.ts` 与 `core/*.tsx` 的 `tsconfig.json`、包清单和 `setup.mjs`。插件以 TypeScript 源码交付，Roam 负责加载。`setup.mjs` 由 esbuild 独立打包，只依赖 Node.js。源目录不能直接安装。

- `npm run check`：执行 TypeScript 类型检查、Biome 格式与规则检查（覆盖 `packages/`、`scripts/`、`services/`、`test/`）、插件构建，并对两个构建目录分别运行 `pi-roam plugin check`。
- `npm test`：覆盖采集、权限、加密、索引、Homes 服务与备份、离线队列、水位防分叉、交接、GitHub 模拟响应与端到端流程。测试仅使用回环地址、临时目录、虚构数据、脚本模型与受控 `testHarness`，不调用真实外部服务或模型。每个端到端测试文件会启动多个 Roam 实例，争用 CPU 时容易超时，因此测试文件逐个运行。
- `npm run test:page`：通过临时 Chrome 和手机视口验证两个插件共装时的设置入口、未配置状态、Homes 在线/队列视图与重载后的启用状态。Windows 上测试不加载 SSH，`test/links.mjs` 只给测试和插件检查进程提供目录联接。
- `npm run packages`：先运行检查，再执行 `npm pack`。验证包时，把两个压缩包中 `package/` 下的内容分别解压到同一临时目录中的 `chronicle/` 和 `courier/`，将 `HOMES_PACKED_DIR` 指向临时目录再执行 `npm test`。端到端测试会加载解压的插件。版本号取自各包的 `plugin.json`。发布前核对包内容、版本和目标仓库；这些脚本都不发布。

## 发布

两个插件沿用独立的 PR 检查（`.github/workflows/check.yml`）与发版工作流（`.github/workflows/publish.yml`）。

发版前更新目标插件的 `plugin.json` 版本号和 [更新记录](../CHANGELOG.md)。合并后，在通过检查的提交上为对应插件创建 GitHub Release，标签格式为 `chronicle-v0.2.0` 或 `courier-v0.2.0`。两个包在 npm 上各自授权同一仓库的 `publish.yml` 使用可信发布。工作流核对标签与 `plugin.json` 版本号、构建并测试两个包，只发布标签对应的压缩包并附带来源证明。发布后核对 npm 的 `latest` 和安装包。公共代码变更如需同时交付，应分别创建两个 Release。

## Homes 客户端同步与缓存

Homes 服务端实现、HTTP/WS 协议、水位校验与备份格式见 [Homes 服务与备份](homes.md)。插件客户端通过 `packages/core/hub.ts` 接入：

- `configureHub(dir, { url, device, token })` 同步写入 `dir/homes.json`（权限 `0600`）。`url` 仅接受无路径的 `https://` 源地址，或本地测试用的回环 `http://127.0.0.1`、`http://[::1]`（不接受 `http://localhost`）。若已有 `homes.json` 或 `homes.sqlite` 绑定了不同服务地址或设备名，配置会拒绝覆盖；仅允许同设备、同地址更换令牌。`dir` 由 `packages/core/config.ts` 的 `directory(service, dataDir, home)` 确定。
- `openHub(channel, dir)` 同步打开对应通道的 `Hub<C>`；仅在 `homes.json` 不存在时返回 `undefined`，由插件转入旧模式检查。若 `homes.json` 存在但内容非法或缓存归属不匹配，启动报错且不回退旧模式。
- `Hub<C>.db` 是该插件独立的 `DatabaseSync` 实例（文件位于 `dir/homes.sqlite`，权限 `0600`，`synchronous=FULL`、`secure_delete=ON`），供缓存队列（`hub_updates`）、状态与水位（`hub_state`）、拒绝记录（`hub_rejected`）、权限配置与主题映射共用。不兼容带历史记录但缺少位置标识的旧内部测试库，遇到时直接安全拒绝。
- `start(consume, signal)` 在开始联网前先分批同步回放本地缓存，再异步连接服务端；`consume` 只同步更新本地内存视图，不在其中发信。
- `publish(input, commit)` 在同一事务中原子完成首次入队（`seq = 0`）与 `commit`，消费函数同步收到本机 `seq = 0` 的更新，并由 Hub 自动安排异步发送；同键同内容重试直接返回原记录且不再执行 `commit`。重放和服务端拉回同 `id` 记录时均须保持幂等。
- **`hub.sync()` 约定**：`hub.sync()` 只供设置页的“立即同步”按钮主动调用。它会清除 `hub_rejected` 中的先前拒绝提示并触发一轮同步，**不清除待发送队列，不清除尚未确认的禁录，也不会解除因历史分叉触发的持久暂停**。自动同步（含 `publish` 自动触发、WS 唤醒和 30 秒定时拉取）由 Hub 内部调度，不调用 `hub.sync()`。编年史和信使仅在各自的 `sync` RPC 中调用 `hub.sync()`。
- **水位证明与持久暂停**：
  - 服务端在每次 `Receipt` 与 `Changes` 成功响应中返回 `anchor: string`（32 位小写 hex 持久位置标识，`through = 0` 时为空串）。客户端持久化见过的最大水位 `seq + anchor`（包含已送达的 `POST` 回执，允许大于已读游标），并在 `/v1/chronicle` 和 `/v1/courier` 的每次 `GET`/`POST` 请求中一律必填 `X-Homes-Checkpoint`：有历史时传 `<seq>:<anchor>`，无历史（含首次请求、独立脚本）时显式传 `0`（仅适用 `GET ?after=0` 或无 `after` 的 `POST`）。`/v1/devices` 与 `/v1/watch` 不带该头。
  - 已认证的两频道请求若缺头，服务端在提交/读取前返回 `428` JSON `{"error":"checkpoint_required"}`（不写入，无须回传该头；未认证仍先返回 `401` 且不要求回传）；携带错误格式水位头，或 `GET` 中 `after` 大于携带的水位 `seq`（含传 `0` 且 `after > 0`），返回 `400`（`invalid`）。携带合法非零水位头时，服务端在读写同一事务内先于幂等、禁录和交接状态核对：若库中对应序号记录不存在或位置标识不符，以及 `after > last`，均返回 `409` JSON `{"error":"history_changed"}`（带 `X-Homes-Protocol: 1`）。
  - 已认证两频道请求带格式正确的 `X-Homes-Checkpoint`（含 `0`）时，服务端在成功和错误响应（含 `409 history_changed`）中均原样回传该头；客户端仅采信回传值完全一致的响应，漏回传或错回传不视为永久拒绝，也不推进游标、确认回执或触发/解除暂停，提示检查代理并保留队列退避。
  - 客户端收到确证的 `history_changed`（带 `X-Homes-Protocol: 1` 且一致回传 `X-Homes-Checkpoint`）或水位回退时，保留待发送队列并持久暂停自动收发；重启、换令牌或“立即同步”均不自动解封。人工在停机并保护原缓存后执行 `node setup.mjs resume DATA`，仅在重新验证设备与水位匹配后才解除暂停。
- **队列与协议错误处理**：
  - 服务端业务错误均携带 `X-Homes-Protocol: 1` 并返回匹配的 JSON 错误码（`400 invalid`、`401 unauthorized`、`403 forbidden`、`409 conflict/forgotten/history_changed`、`428 checkpoint_required`）。
  - Hub 仅把具备 `X-Homes-Protocol: 1`、一致回传 `X-Homes-Checkpoint` 且状态码与错误码相符的 `400 invalid`、`403 forbidden`、`409 conflict`、`409 forgotten` 作为永久拒绝处理：普通记录移出 `hub_updates`、记入 `hub_rejected` 并经 `onRejected(item, status)` 撤回 `seq = 0` 临时视图（`409 forgotten` 直接移除该页不报错）。被拒记录重启后不回放，同一 `key` 可重新入队。
  - 交接步骤须收到 `seq > 0` 的同 `id` 更新才算得到确认。
  - 未确认的 `forget` 优先于拉取和普通记录发送；若被服务端拒绝，本机仍保持禁录生效且保留在队列中不移出，当轮跳过以免阻塞其他记录，后续同步自动重试。
  - `428 checkpoint_required` 视为临时代理错误，优先于业务响应语义：保留待发送队列并退避重试，既不触发持久暂停也不解除暂停。反向代理返回的 `400`/`403`/`409`/`413`（无 `X-Homes-Protocol: 1`、HTML 错误页、错误码不匹配或未一致回传水位头）以及所有 `413` 响应一律保护队列并退避重试，不丢弃待发送记录。`401` 保留队列并报错；`429`、断线或 `5xx` 保留队列并按指数退避（上限 60 秒）重试。错误和日志禁止包含令牌或其他秘密。
- `afterPull` 在拉取完成后运行，负责生成设备回执（如信使的 `received`）。离线时 `devices()` 保留上次设备列表但全部显示为离线。`close()` 释放网络连接与数据库资源。

两插件的设置契约 `Overview` 包含可选字段 `transport?: "homes" | "github" | "folder"` 和 `devices?: { device: string; online: boolean; lastSeen: number }[]`。处于 Homes 模式时，服务端返回 `transport: "homes"` 及来自 `hub.devices()` 的设备在线状态，设置页借助 `packages/core/settings-ui.tsx` 的公共组件展示状态行、“同步方式”“离线队列”“上次同步”延迟提示与“设备状态”；其中设备名单取自最近一次与服务端的通信，两插件在同步出错、延迟、状态读取失败或本机未在线时均不再据此显示在线或离线。旧模式不要求显式填充这两个字段。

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

## 信使

固定信箱模式下每台设备绑定一个主代理会话；开启按任务分信后，每个主题对应一个本机会话（按上述 `personal.ts` 规则检查单人私人权限与祖先工作区邀请）。Homes 模式通过 `HomesPost` 封装 `Hub<"courier">`，旧模式通过 `SignedPost` 封装 `Journal`，两者共用权限与路由检查，数据库相互独立；若 `homes.json` 无效或缓存身份不符，启动失败时保留 `transport: "homes"` 并提示检查 Homes 地址、设备令牌和数据库，不回退旧模式。

`send` 需要本机唯一的 `key`，相同键和内容重试返回原信。Homes 模式下固定信箱普通信沿用原 `key`（形似 64 位十六进制散列值的键除外，会再次散列避免与主题信或步骤键冲突），主题信按主题与 `key` 散列生成提交键，步骤按原信 ID 与动作散列；服务端统一生成 `<device>/<key>`。`list` 读取本地视图，`respond` 提交回信或交接步骤。`received` 是信箱自动发的设备回执，不表示代理读过；若被服务端拒绝，Homes 模式将其原信 ID 记入 `refused_receipts` 避免每轮重复提交，被永久拒绝的临时信件或步骤经 `onRejected` 从内存视图撤回。

开启提醒时，服务端定期检查变化，合并为不带信件内容的提示，以会话和变化集合生成请求 ID，通过 `SessionControl` 投给会话：

- **双重权限检查**：由于获取 `SessionControl` 会启动会话工作进程，投递前先核查单人实例与私人会话权限（防止已共享会话被反复启动或保活），启动进程后、实际发送提醒前再次核查权限。
- **单次超时与独立退避**：单次提醒投递最多等待 30 秒；失败后按会话独立退避（从 6 秒递增至 5 分钟），与自动建会话退避相互独立，不阻塞其他会话。所有者修改路由设置后立即重置退避；进展无变化时请求 ID 不变，重试不会重复提醒。

交接按发送设备与引用关系重建，不按到达顺序或时钟排序。`letter` 始终指向原信，`ready` 引用原信，`release` 引用本次 `ready`，`take` 或 `return` 引用本次 `release`。接收方放行后复核失败可退回，原设备收到 `returned` 后才可恢复。退回和确认接管互斥。收件方只能在准备前拒绝，发件方只能在放行前取消。每一步要求填写核对清单，插件无法证明清单真实，也无法阻止其他工具继续修改文件。原机放行后若收不到确认，保持停写并人工核对对方状态。不要用新的幂等键重复发起同一交接。
