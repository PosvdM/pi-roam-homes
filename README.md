# Pi Roam Homes

两个独立的 Pi Roam 插件。每台设备都能单独工作，设备之间用 GitHub 私有仓库交换密文。

- [Chronicle · 编年史](packages/chronicle/README.md)：按会话授权归档，补录历史，离线检索多台设备上的对话原文。
- [Courier · 信使](packages/courier/README.md)：传话、求助、收回执。交接时，接收方先核对工作，原设备停止写入并放行，接收方再确认接管。

安装任意一个即可使用它的全部功能，不需要公共插件。两者都适用于同一人控制的设备。请为它们分别准备仓库和密钥，先用虚构数据验证，再决定开放哪些会话。详见[配置与恢复](docs/configuration.md)。

## 从源码安装

需要 Node.js 26.15.1 或更高版本、npm 和 Pi Roam 1.12.0。以下命令在仓库根目录运行。构建产物在 `dist/`，重新构建会替换这两个目录。长期安装时，请把需要的目录复制到固定位置，按对应插件的 README 操作。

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

页面测试需要 Chrome 或 Chromium。测试使用临时 Roam 实例、脚本模型和虚构数据，不需要 GitHub 令牌。`npm run packages` 在 `dist/` 生成两个独立的 npm 压缩包，不发布。参见[实现与测试](docs/maintenance.md)。

许可：[AGPL-3.0-or-later](LICENSE)。
