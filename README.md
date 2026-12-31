# trae-ark-usage

在 Trae / VS Code 状态栏展示火山方舟（Volcengine Ark）Coding Plan 的额度用量，支持多账号 SSO 登录、按真实账号去重与账号切换。

## 功能特性

- **多账号管理**：每个火山账号使用独立的 arkcli 配置根，凭据物理隔离，互不污染
- **SSO 登录与重新授权**：基于官方 `arkcli auth login --no-browser`，自动打开浏览器并等待授权回调；当 arkcli 回退到原生 SSO 两阶段流程时，面板会显示跨设备授权码输入入口。凭据失效时可在账号面板对原配置目录重新登录，无需先退出再添加账号
- **按真实账号去重**：直接复用 `usage plan` 返回的 `viewer.account_id` 聚合，同一身份的多份登录目录只显示一个条目；仅在身份缺失或打开账号管理时调用 `auth whoami`，减少高频刷新的子进程数量
- **醒目状态栏**：仅显示账号或当前窗口名称及用量百分比；正常状态使用主题前景色，已用 ≥ 60% 显示黄底、≥ 90% 显示红底。悬停面板以三列宽间距表格展示 5 小时 / 本周 / 本月的已用与重置时间，已用百分比按阈值着色，次要信息使用弱化主题色
- **阈值告警**：跨过 60% / 90% 时弹出一次性通知；网络超时会自动重试一次，仍失败时保留上次成功百分比并标记“更新延迟”，认证失效才标记为“需重新登录”并使用红底提示
- **零密钥存储**：扩展本身不读取、不保存任何 AccessKey / Secret / Token，所有凭据由 arkcli 管理，扩展只负责进程编排

## 环境要求

- Trae 或 VS Code 1.90 及以上
- 本机已安装火山方舟官方命令行工具 **arkcli**，并满足以下任一条件：
  - `arkcli` 已在系统 PATH 中，可在终端直接运行（Windows 下扩展会自动识别 npm 生成的 `.cmd` 启动器，无需额外配置）
  - 在设置里通过 `traeArkUsage.arkcliPath` 显式指定 arkcli 可执行文件的完整路径

arkcli 是火山引擎官方发布的命令行工具（npm 包 `@volcengine/ark-cli`），可通过 npm 全局安装：

```bash
npm install -g @volcengine/ark-cli
```

本扩展不内置 arkcli，所有网络请求与凭据均由本机 arkcli 处理，扩展只负责进程编排。

## 安装方式

本扩展未上架官方扩展市场，请通过 VSIX 安装。

### 1. 获取 VSIX

从 [GitHub Releases](https://github.com/ajgeg/trae-ark-usage/releases) 下载最新版本的 `trae-ark-usage-<版本>.vsix`；也可按文末“本地构建”自行打包。

### 2. 在 Trae 中安装

1. 打开扩展面板：左侧活动栏点击扩展图标，或按 `Ctrl+Shift+X`
2. 点击扩展面板右上角的 `…`（更多操作）
3. 选择 **从 VSIX 安装… / Install from VSIX…**
4. 选中下载的 `.vsix` 文件，确认后执行一次 **重载窗口 / Reload Window**（`Ctrl+Shift+P` 输入 Reload Window）

### 3. 在 VS Code 中安装

步骤与 Trae 一致：扩展面板（`Ctrl+Shift+X`）→ 右上角 `…` → **从 VSIX 安装…** → 选择文件 → 重载窗口。

> 卸载：在扩展列表中找到 “Ark Coding Plan 用量”，点击卸载后重载窗口即可。

## 快速开始

1. 确认 arkcli 可用：在终端执行 `arkcli --version` 能正常输出版本号；若提示找不到命令，请在设置中配置 `traeArkUsage.arkcliPath`
2. 安装扩展并重载窗口后，命令面板（`Ctrl+Shift+P`）执行 **`Ark: 管理账号（登录/退出）`**
3. 在打开的账号面板中点击 **登录新账号**，浏览器会自动跳转到火山引擎 SSO 授权页
4. 完成授权后面板自动出现该账号，状态栏开始展示用量
5. 需要多个账号时重复登录即可，扩展按 `account_id` 自动去重

## 命令

在命令面板（`Ctrl+Shift+P`）中输入 `Ark` 可检索到以下命令：

| 命令 | 说明 |
| --- | --- |
| `Ark: 管理账号（登录/退出）` | 打开账号管理面板，支持登录、查看、重新登录、退出；账号识别失败的配置目录也会显示具体错误并可重新授权 |
| `Ark 用量: 刷新` | 立即刷新所有账号用量 |
| `Ark 用量: 打开控制台` | 打开火山方舟控制台 |

点击正常或普通异常的状态栏条目可手动刷新；显示“需重新登录”时，点击该条目会直接打开账号管理面板。

## 配置项

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `traeArkUsage.arkcliPath` | `""` | arkcli 可执行文件路径。留空则使用系统 PATH 中的 arkcli；若命令不在 PATH，请在此填写完整路径 |
| `traeArkUsage.product` | `coding-plan` | 套餐类型，个人版 `coding-plan`、团队版 `coding-plan-team` |
| `traeArkUsage.intervalMinutes` | `5` | 自动刷新间隔（分钟），最小 1 |
| `traeArkUsage.showRemaining` | `false` | 状态栏显示剩余百分比，默认显示已用百分比 |
| `traeArkUsage.alertOnThreshold` | `true` | 用量跨过 60% / 90% 阈值时弹出一次性通知，同一档位只提醒一次，回落后再次跨过才重复 |

## 阈值告警与诊断

- **阈值告警**：当前窗口用量跨过 60% 时弹警告、跨过 90% 时弹错误通知，通知内可一键打开火山方舟控制台。同一档位只提醒一次，避免每个刷新周期重复打扰；用量回落到阈值以下后再次跨过才会重新提醒，可用 `traeArkUsage.alertOnThreshold` 关闭。
- **登录失效与重新授权**：arkcli 通常会自动续期短期凭据，不需要频繁填写授权码；只有刷新凭据失效、被撤销或返回 `refresh_token is invalid`、`STS 续期失败`、`401 CredentialInvalid` 等错误时才需要重新授权。点击状态栏的“需重新登录”条目打开账号面板，再点击对应账号的“重新登录”。如果 `whoami` 已失败，配置会显示在“账号识别失败”区域，同样可以直接重新登录。登录失败时面板与 **Ark Usage** 输出会保留脱敏后的具体错误。
- **诊断日志**：扩展在输出面板提供名为 **Ark Usage** 的通道（`Ctrl+Shift+U` 后在右侧下拉选择），记录每次刷新识别到的账号、各账号用量以及查询失败的具体原因，排查“状态栏显示异常”时优先查看这里。

## 工作原理

- 扩展为每个账号在 `globalStorage/accounts/` 下创建独立目录，并把它作为 arkcli 的配置根：
  - Windows 下仅注入 `USERPROFILE` 并移除 `HOME`
  - 类 Unix 下注入 `HOME`
- 登录调用 `arkcli auth login --no-browser`：默认优先 broker 流程，从输出中解析 SSO URL，浏览器授权完成后进程退出码为 0 即判定成功；若 CLI 返回 `authorize_pending`，说明回退到原生 SSO 两阶段流程，面板会展示授权码输入并调用 `--no-browser --code` 完成登录
- 用量查询调用 `arkcli usage plan --product coding-plan --format json`；显式指定产品可跳过订阅发现，返回的 `viewer` 同时用于账号去重和名称展示。网络类错误在 2 秒后重试一次，认证、套餐和参数错误不重试
- 身份缓存保存在 `globalStorage/identity-cache/`；仅当 usage 未返回身份、打开账号管理或退出账号时调用 `arkcli auth whoami --format json`。该缓存只保存账号 ID 和名称，不保存令牌

> 注意：arkcli 的 `--profile` 是同一身份下的资源档（如 coding-plan / 平台按量），并非多账号。不同火山账号必须使用独立配置根，本扩展据此设计。

## 安全说明

- 扩展不包含任何硬编码密钥，所有网络请求均由本机 arkcli 发起
- 账号凭据保存在 arkcli 自己的配置目录中，受操作系统用户目录权限保护
- 卸载扩展不会删除已登录凭据，如需退出请在账号面板操作或手动清理对应配置根

## 本地构建

```bash
npm i -g @vscode/vsce
vsce package --no-dependencies
```

生成的 `.vsix` 文件按上文“安装方式”加载即可，产物已被 `.gitignore` 忽略，不会进入版本库。

## 许可证

[MIT](./LICENSE)
