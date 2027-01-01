# Pi Roam Homes

两个独立的 Pi Roam 插件，以及配套的自托管同步服务与独立 Markdown 备份脚本。每台设备都能单独工作，支持通过常驻 Homes 服务实时同步，也兼容原有的 GitHub 加密分块和本地目录模式。

- [Chronicle · 编年史](packages/chronicle/README.md)：按会话授权或批量授权本机符合条件的私人会话，补录历史，离线搜索多台设备上的对话原文。
- [Courier · 信使](packages/courier/README.md)：按任务分信，传话、求助、收回执。同一项目用新会话发起下一项工作，回信各回各的会话。交接时，接收方先核对工作，原设备停止写入并放行，接收方再确认接管。

## 0.3.0 的功能与升级注意事项

- **编年史**：实例所有者可以从侧栏阅读各设备同步的档案，在来源设备上永久收录或删除档案。已授权的对话照常同步，默认连续 14 天没有新消息，来源设备核实后自动永久收录。在此之前彻底删除 Pi 原会话，来源设备收到明确通知并核实后也会删除档案（旧版 Homes 或未激活的库暂缓自动删除）。永久收录后删除原会话不影响档案。详见[收录与删除条件](docs/configuration.md#编年史档案的保留与删除)。
- **信使**：在私人会话中直接展示信件、回信和任务进展。跨设备任务默认关闭，仅在支持任务通道的 Homes 服务上可用。双方分别授权后，接收设备用没有工具权限的子代理处理文本，不能访问本机文件或执行命令。详见[跨设备任务与会话卡片](docs/tasks.md)。
- **Homes 与备份**：升级插件不会升级服务或迁移数据库。**启用可读备份但未激活永久收录时，仍会导出所有未禁录的对话。** [停服并离线激活](docs/homes.md#永久收录的离线激活)后保留已有备份，只为永久收录的对话追加内容。禁录优先，但不能清除 Git 历史。

## 同步与授权

两个插件独立安装与授权，不需要公共插件，适用于同一人控制的单人实例。安装、初始化和升级都不会自动授予权限，须由实例所有者在全局设置中手动确认启用：

- Homes 服务（推荐）：在受控主机运行常驻 Homes 服务，由外部反向代理提供 HTTPS 与 WSS，各设备实时同步并查看在线状态与离线队列。如需留存可读归档，可在服务端主机另行配置独立定时脚本，导出可读 Markdown 备份到个人 GitHub 私有仓库；备份不由插件自动执行。详见 [Homes 服务与备份](docs/homes.md)。
- 旧模式兼容：不运行常驻服务时，可继续使用 GitHub 私有仓库密文分块或本地目录同步。升级插件不切换模式，也不自动迁移或继承旧数据、凭据与授权。

请先用虚构数据验证同步与权限，再决定开放哪些会话。接入步骤、授权与恢复边界见 [配置与恢复](docs/configuration.md)。

## 安装

需要 Pi Roam 1.12.0 或兼容的 1.x 版本，以及 Node.js 26.15.1 或更高版本。以下命令从 npm 安装指定版本的正式包。只运行需要的命令：

```sh
pi-roam plugin install npm:pi-roam-chronicle@0.3.0
pi-roam plugin install npm:pi-roam-courier@0.3.0
```

安装后运行对应插件的 `setup.mjs` 接入 Homes 服务或配置旧模式，再由实例所有者在全局设置中启用所需功能。未配置时，插件不归档、不联网。若找不到脚本或 Pi Roam 无法调用 npm，可按 [配置与恢复](docs/configuration.md) 下载并手动安装。

## 从源码安装

以下命令在仓库根目录构建当前源码，不从 npm 下载正式插件包。把需要的 `dist/chronicle/` 或 `dist/courier/` 复制到固定位置，再进入复制后的目录运行 `pi-roam plugin install .`。重新构建会替换这两个构建目录。

```sh
npm ci --ignore-scripts
npm run build
```

## 开发与验证

```sh
npm run check
npm test
npm run test:page
npm run packages
```

页面测试需要 Chrome 或 Chromium，`npm run test:page` 运行 `test/` 下全部 `*.page.mjs` 页面用例。测试只使用回环地址、临时目录、脚本模型和虚构数据，不调用真实外部服务。`npm run packages` 在 `dist/` 生成两个独立的 npm 压缩包，不发布。架构、接口与发布流程见 [实现与测试](docs/maintenance.md)。

许可：[AGPL-3.0-or-later](LICENSE)。
