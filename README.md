# DSH Remote

在 Mac 的 DSH Desktop 中审批手机配对，通过 Tailscale Serve 访问同一份会话。`dsh-remote` 和 `@local/dsh-remote-sync` 支持两个 DSH 版本：`0.4.0-alpha.1` 和 `0.4.0-rc.1`。本仓库只用于开发，构建和测试不会安装插件，也不会切换运行中的版本。

`sync/` 中的同步插件需单独安装，主包构建不包含它。浏览器通过 `*.ts.net` 私网 HTTPS 访问时，插件会在页面回到前台后刷新会话列表。撤销 `session/list` 权限会停止同步检查，恢复权限后自动重启。

## 开发与验证

在仓库根目录使用 Node.js 24 和 npm：

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

`npm test` 先构建再执行离线测试。测试使用模拟的通知和进程接口，HTTP 测试只监听本机回环地址。通用构建不启用私网转发或通知，也不覆盖设备撤销记录的范围。

## 宿主兼容性检查

更新 DSH 或插件客户端前，即使版本号没变，也要检查实际构建产物。`npm test` 使用离线样例，`check:compat` 加载指定宿主的客户端。两者都模拟配对审批和权限撤销，不连接真实设备。

1. 在可信的 DSH 源码目录中构建目标版本的 `locale` 和 `remote-connection` 客户端。
2. 在本仓库运行上述 `npm test`，生成插件客户端。
3. 将下方路径替换为 DSH 源码根目录，在本仓库运行：

   ```sh
   npm run check:compat -- "<DSH 源码根目录>"
   ```

Desktop 和 Web 各检查两种注册顺序，四项都应显示 `OK`。宿主始终挂载 Remote 服务。远程连接设置和配对通知在 Desktop 只由插件提供，在 Web 只由宿主提供。若提示 `remoteConnection` 语言包重复注册，请暂停更新，确认宿主在 Desktop 挂载 Remote 后就返回。

## 本机构建

已有 `remote.local.json` 时直接执行 `npm run build:local`。首次在另一台 Mac 准备配置时，先确认 Desktop 信任该私网域名，并在图形版 Tailscale 中启用 Serve。

1. 复制示例，保留已有本机配置：

   ```sh
   cp -n remote.example.json remote.local.json
   ```

2. 从图形版客户端查询本机节点：

   ```sh
   /Applications/Tailscale.app/Contents/MacOS/Tailscale status --json
   ```

3. 将 `Self.DNSName` 去掉末尾的点后填入 `hostname`，将 `Self.ID` 填入 `nodeID`。保留示例的 `cli`。已有配对时，沿用原插件的 `logoutRealm`，它决定设备撤销记录的范围，不是新的监听端口。首次部署可用固定名称，例如 `desktop-remote`。
4. 生成本机专用配置：

   ```sh
   npm run build:local
   ```

`lib/cordis.patch.yml` 包含本机参数。不要分享本机构建目录。`npm run build`、`npm test` 和 `npm pack` 都会重建通用版本。请将实际部署目录与源码仓库分开，避免开发时重载插件。不要删除 Desktop 当前链接的安装目录。

## 从 master 准备部署

在干净的 `master` 分支上准备好本机配置后，运行：

```sh
git fetch origin master
npm run stage:master
```

脚本检查 `HEAD`、`master` 与 `origin/master` 是否一致。它从该提交导出文件，在临时目录中安装依赖并运行测试，再用本机配置构建。产物位于 `~/Library/Application Support/DSH Remote/releases/<提交哈希>/`。`REVISION` 记录来源提交。已有同名目录时脚本会停止，不会覆盖正在使用的版本。

在 Desktop 的插件管理中安装脚本输出的目录。从 `@local/desktop-remote-settings` 迁移或更新版本时，先保留旧目录，再移除旧插件并安装目标版本。手机连接会短暂中断。

沿用同一 Desktop 配置档和私网域名，在之前配对的浏览器中刷新并确认能看到历史会话。若新版本无法连接，重新安装旧目录。**不要把本机产物上传到 GitHub。**

## 配对与通知

1. 在手机上连接同一 Tailscale 私网，打开 `https://<hostname>/`，申请配对。
2. 在 Mac 的**设置 → 远程连接**中核对两端配对码。批准后浏览器拥有完整操作权限。可在设备管理中撤销登录。
3. 如需通知，运行 `scripts/设置 Bark.command`，按提示输入设备密钥。该脚本会发送测试通知，成功后才保存到 `~/.config/dsh-remote/bark.key`。再次运行并输入 `off` 可关闭通知。

通知只向 `api.day.app` 发送设备密钥及任务状态，不包含会话正文或链接。密钥不属于项目配置。请勿开启 Funnel。若入口不可用，检查图形版节点是否在线、证书是否有效，以及私网端口 `443` 是否已被其他服务占用。

## 代码来源

`src/` 包含宿主、转发助手和通知模块的 TypeScript 源码。`vendor/remote-connection.cjs` 固定了本地 DSH `0.3.0-rc.2` 的客户端构建输入，来自 `deepseek-harness` 提交 `7a3fad9d9d` 加本地移除 Desktop 提前返回的改动。

`scripts/client.mjs` 校验摘要后生成仅在 Desktop 使用的适配版本。更新上游时，请先核对注册逻辑和测试基准。第三方许可证位于 `vendor/`。
