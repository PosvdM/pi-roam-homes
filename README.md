# Pi Roam Homes

两个独立的 Pi Roam 插件，以及配套的自托管同步服务与独立 Markdown 备份脚本。每台设备都能单独工作，支持通过常驻 Homes 服务实时同步，也兼容原有的 GitHub 加密分块和本地目录模式。

- [Chronicle · 编年史](packages/chronicle/README.md)：授权单个会话或全部符合条件的主会话，补录历史，离线检索多台设备上的对话原文。
- [Courier · 信使](packages/courier/README.md)：按任务分信，传话、求助、收回执。同一项目用新会话发起下一项工作，回信各回各的会话。交接时，接收方先核对工作，原设备停止写入并放行，接收方再确认接管。

两个插件独立安装与授权，不需要公共插件，适用于同一人控制的单人实例。安装、初始化或升级都不会自动授予任何权限，须由实例所有者在各设备的 Pi Roam 原生全局设置中手动确认启用：

- **Homes 服务（推荐）**：在受控主机运行常驻 Homes 服务，由外部反向代理提供 HTTPS 与 WSS，各设备实时同步并展示在线状态与离线队列。如需留存可读归档，可在服务端主机另行配置独立定时脚本，将快照导出为可读 Markdown 备份到个人 GitHub 私有仓库；该备份属于服务端运维能力，不由插件自动执行。部署与安全方案见 [Homes 服务与备份](docs/homes.md)。
- **旧模式兼容**：不运行常驻服务时，可继续使用 GitHub 私有仓库密文分块或本地目录同步。升级插件不切换模式，也不自动迁移或继承旧数据、凭据与授权。

请先用虚构数据验证同步与权限，再决定开放哪些会话。接入步骤、授权与恢复边界见 [配置与恢复](docs/configuration.md)。

## 安装

需要 Pi Roam 1.12.0 或兼容的 1.x 版本，以及 Node.js 26.15.1 或更高版本。只运行需要的安装命令：

```sh
pi-roam plugin install npm:pi-roam-chronicle
pi-roam plugin install npm:pi-roam-courier
```

安装后还需运行对应插件的 `setup.mjs` 接入 Homes 服务或配置旧模式，再由实例所有者在 Pi Roam 全局设置中启用所需功能。未配置时，插件不归档、不联网。若找不到脚本或 Pi Roam 无法调用 npm，可按 [配置与恢复](docs/configuration.md) 下载并手动安装。

## 从源码安装

在仓库根目录执行以下命令。把需要的 `dist/chronicle/` 或 `dist/courier/` 复制到固定位置，再进入复制后的目录运行 `pi-roam plugin install .`。重新构建会替换这两个构建目录。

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

页面测试需要 Chrome 或 Chromium。测试只使用回环地址、临时目录、脚本模型和虚构数据，不调用真实外部服务。`npm run packages` 在 `dist/` 生成两个独立的 npm 压缩包，不发布。架构、接口与发布流程见 [实现与测试](docs/maintenance.md)。

许可：[AGPL-3.0-or-later](LICENSE)。
