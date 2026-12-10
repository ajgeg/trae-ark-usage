# trae-ark-usage

在 Trae / VS Code 状态栏展示火山方舟（Volcengine Ark）Coding Plan 的额度用量，支持多账号 SSO 登录、按真实账号去重与账号切换。

## 功能特性

- **多账号管理**：每个火山账号使用独立的 arkcli 配置根，凭据物理隔离，互不污染
- **SSO 登录**：基于官方 `arkcli auth login --no-browser` 两阶段授权，自动打开浏览器并监听本地回调，无需手动粘贴密钥；另提供跨设备授权码兜底入口
- **按真实账号去重**：通过 `arkcli auth whoami` 返回的 `account_id` 聚合，同一身份的多份登录目录只显示一个条目，避免“两个一样的账号”
- **状态栏额度**：多账号各显示一个条目，含账号名与当前窗口已用百分比，悬停查看 5 小时 / 本周 / 本月三个窗口的已用、剩余与重置时间
- **阈值配色**：已用 ≥ 60% 变黄、≥ 90% 变红
- **兼容 DSH 账号**：自动识别 DSH（Deep Shell Helper）已登录的账号并只读展示，插件自身登录的账号可在面板内退出
- **零密钥存储**：插件本身不读取、不保存任何 AccessKey / Secret / Token，所有凭据由 arkcli 管理，插件只负责进程编排

## 环境要求

- Trae 或 VS Code 1.90 及以上
- 本机已安装 [arkcli](https://www.volcengine.com/)，满足以下任一条件即可：
  - 安装了 DSH，插件会自动探测其内置的 arkcli
  - arkcli 在系统 PATH 中
  - 在设置里通过 `traeArkUsage.arkcliPath` 显式指定可执行文件路径

## 快速开始

1. 安装扩展后，命令面板执行 **`Ark: 管理账号（登录/退出）`**
2. 在打开的账号面板中点击 **登录新账号**，浏览器会自动跳转到火山引擎 SSO 授权页
3. 完成授权后面板自动出现该账号，状态栏开始展示用量
4. 需要多个账号时重复登录即可，插件按 `account_id` 自动去重

## 命令

| 命令 | 说明 |
| --- | --- |
| `Ark: 管理账号（登录/退出）` | 打开账号管理面板，支持登录、查看、退出 |
| `Ark 用量: 刷新` | 立即刷新所有账号用量 |
| `Ark 用量: 打开控制台` | 打开火山方舟控制台 |

点击状态栏条目等同于手动刷新。

## 配置项

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `traeArkUsage.arkcliPath` | `""` | arkcli 可执行文件路径，留空则自动探测 DSH 内置版本或 PATH |
| `traeArkUsage.product` | `coding-plan` | 套餐类型，个人版 `coding-plan`、团队版 `coding-plan-team` |
| `traeArkUsage.intervalMinutes` | `5` | 自动刷新间隔（分钟），最小 1 |
| `traeArkUsage.showRemaining` | `false` | 状态栏显示剩余百分比，默认显示已用百分比 |

## 工作原理

- 插件为每个账号在 `globalStorage/accounts/` 下创建独立目录，并把它作为 arkcli 的配置根：
  - Windows 下仅注入 `USERPROFILE` 并移除 `HOME`
  - 类 Unix 下注入 `HOME`
- 登录调用 `arkcli auth login --no-browser`，从输出中解析 SSO URL，进程在本地回调端口等待授权，退出码为 0 即判定登录成功
- 用量查询调用 `arkcli usage plan --product coding-plan --format json`
- 身份识别调用 `arkcli auth whoami --format json`，以 `account_id` 作为账号唯一标识

> 注意：arkcli 的 `--profile` 是同一身份下的资源档（如 coding-plan / 平台按量），并非多账号。不同火山账号必须使用独立配置根，本插件据此设计。

## 安全说明

- 插件不包含任何硬编码密钥，所有网络请求均由本机 arkcli 发起
- 账号凭据保存在 arkcli 自己的配置目录中，受操作系统用户目录权限保护
- 卸载插件不会删除已登录凭据，如需退出请在账号面板操作或手动清理对应配置根

## 本地构建

```bash
npm i -g @vscode/vsce
vsce package --no-dependencies
```

生成的 `.vsix` 可通过 Trae / VS Code 的“从 VSIX 安装”加载。

## 许可证

[MIT](./LICENSE)
