<div align="center">

<img src="icons/dsh-doubao-dock-256.png" width="96" alt="豆包驿站图标" />

# Doubao Dock · 豆包驿站

**把豆包「工作」模型带进 DeepSeek Harness。**

浏览器登录 · 多账号管理 · 模型配置与测试 · 对话积分

[![npm version](https://img.shields.io/npm/v/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![npm downloads](https://img.shields.io/npm/dt/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![GitHub stars](https://img.shields.io/github/stars/Jensen0925/dsh-doubao-dock?style=flat&logo=github)](https://github.com/Jensen0925/dsh-doubao-dock/stargazers)
[![CI](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml/badge.svg)](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

简体中文 · [English](README.en.md)

[安装与更新](#安装与更新) · [快速开始](#快速开始) · [功能介绍](#功能介绍) · [常见问题](#常见问题) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/Jensen0925/dsh-doubao-dock/issues)

</div>

用自己的豆包工作账号，在 Harness 中选择模型、接收流式回复和思考内容，并将工具调用交给 Harness 执行。插件直接接入宿主的模型选择器，无需另开代理服务。

> 第三方非官方插件，与豆包、字节跳动及 DeepSeek / DeepSeek Harness 运营方无关联。需要有效账号与工作模式权限，模型调用和测试可能消耗工作额度。详见[安全说明](SECURITY.md)。

## 界面预览

| 账号与积分 | 模型配置与测试 |
| :---: | :---: |
| [![多账号、余额与备份管理](docs/assets/accounts-demo.png)](docs/assets/accounts-demo.png) | [![在线模型目录、推理配置与测试](docs/assets/models-demo.png)](docs/assets/models-demo.png) |

截图来自独立开发预览，使用演示数据；点击可查看大图。实际模型、倍率、余额与可用性以豆包服务对当前账号的返回为准。

<details>
<summary>查看暗色主题与窄屏布局</summary>

![豆包驿站暗色界面](docs/assets/dark-demo.png)

<img src="docs/assets/mobile-demo.png" width="390" alt="豆包驿站窄屏账号管理界面" />

</details>

## 安装与更新

安装前请准备：

- 支持第三方组合包（bundle）的 **DeepSeek Harness**。宿主接口按 `0.2.2-rc.5` 核对，详见[兼容说明](docs/DEVELOPMENT.md#环境准备)。
- 可使用豆包 **「工作」模式** 的账号。
- 与插件运行在同一台电脑上的 **Chrome 或 Edge**，用于打开独立登录窗口。

### 在 Harness 中安装

打开插件管理页的安装入口，输入 npm 包名，按提示完成安装与启用：

```text
dsh-doubao-dock
```

npm 发布包已包含编译文件。更新时在插件管理页检查更新，并按宿主提示重启。

<details>
<summary>其他安装方式：CLI、Git、离线安装包与自定义索引</summary>

**使用 CLI**：已配置 Harness CLI 时运行以下命令，将 `web` 换成实际使用的 profile：

```sh
# 安装
dsh plugin --profile web add dsh-doubao-dock

# 更新到最新发布版
dsh plugin --profile web update dsh-doubao-dock@latest
```

**从 Git 安装**：在插件管理页输入仓库地址：

```text
https://github.com/Jensen0925/dsh-doubao-dock.git
```

Git 安装会在本机编译。若宿主提示需要允许构建脚本，在对应 profile 中允许后重试。

**离线安装**：从 [GitHub Releases](https://github.com/Jensen0925/dsh-doubao-dock/releases) 下载 `dsh-doubao-dock-0.2.1.tgz`，核对同次发布的 `SHA256SUMS`，再通过宿主支持的本地安装入口安装。

**自定义索引**：支持格式 1 自定义插件索引的 Harness 版本，可在「插件 → 发现」添加本项目维护的索引源：

```text
https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/main/market-index.json
```

索引指向已发布的 npm 包。更多安装与索引说明见[发布文档](RELEASE.md#给使用者)。

</details>

请通过 Harness 插件管理或 CLI 安装；单独运行 `npm install` 不会在宿主中启用插件。

## 快速开始

1. **登录账号**：打开 **设置 → 豆包 → 账号**，点击 **添加豆包账号**，在新打开的独立浏览器窗口中完成登录。
2. **选择模型**：进入 **模型** 分栏，查看登录后同步的目录；如未加载，点击 **同步在线目录**。勾选需要的模型，调整配置后点击 **保存模型配置**。
3. **开始对话**：返回对话，在模型选择器的 **豆包工作 · Doubao Work** 下选择模型。

> **登录后仍在等待？** 如果提示缺少工作请求身份，请在刚打开的浏览器窗口切到豆包「工作」模式，**手动发送一条消息**，再返回插件等待验证。登录流程不会自动代发消息。

## 功能介绍

### 账号管理与备份

在 **账号** 页添加、重命名、切换或移除账号，检查登录状态与可用额度。浏览器登录使用独立 Chrome / Edge 配置，不读取或修改已有浏览器及豆包客户端的配置；再次登录同一用户会更新已有会话。

支持导出单个账号或全部账号，也可导入本插件生成的 JSON 备份。导入时会通过只读请求验证身份、合并同一用户，并逐项显示结果；每个文件最多 **2 MiB / 50 个账号**。备份只迁移账号，不包含模型配置和额度数据；已有账号时，导入保留当前选择。

**备份包含 Cookie 等明文登录凭据，请勿分享或上传。** 过期会话需要重新登录。

### 模型配置与测试

在 **模型** 页按名称或 Key 搜索，筛选已启用或支持推理的模型，查看目录返回的积分倍率。

| 配置项 | 使用方式 |
| --- | --- |
| 启用模型 | 决定哪些模型出现在 Harness 的模型选择器中。 |
| 思考开关 | 请求开启或关闭思考，实际效果取决于模型支持。 |
| 默认推理强度 | 从在线目录提供的档位中选择。 |
| 上下文长度 | 调整插件使用的上下文预算。 |

改动先保留为草稿，点击 **保存模型配置** 后生效。上下文预算和默认输出长度是插件配置值，不代表上游模型的实际限制。

保存后可点击 **测试模型** 单独验证，也可用 **测试启用模型** 依次测试已启用模型，查看每项结果与耗时。**模型测试会发送真实请求，可能消耗工作额度**；账号检查和积分刷新使用只读接口，不发送模型对话。

### 对话中的积分入口

输入框右侧显示当前账号积分。点击后可查看各账号余额、刷新全部账号、手动切换账号，或直接打开设置。上游明确返回的未来 **7 天**内到期活动积分会单独提示；未获取到的余额显示为 `—`。

账号由你手动选择。插件不会因额度不足或请求失败而自动换号，也不会自动重发已失败的请求。

### 活动记录与诊断

**活动记录** 保留最近 200 条本机操作结果，重启后保留，支持按结果筛选、刷新和清空，不记录 Cookie、设备参数或对话内容。

**诊断** 页汇总插件、账号和模型状态，可复制脱敏诊断。提交问题时，请附 Harness 版本、插件版本、复现步骤和诊断信息。

## 支持范围与注意事项

- **支持**：文本工作流、流式回复、可见思考与 Harness 工具交接。工具执行和审批由 Harness 负责，插件只传递本轮已声明的工具请求与结果。
- **暂不支持**：图片输入、生图、豆包客户端 CUA 与云电脑。
- **签到暂时停用**：自动、批量和单账号签到均不可用；可前往豆包官方客户端查看活动。
- **会话保存在本机**：会话文件与账号备份均未加密。权限与数据处理边界见[安全说明](SECURITY.md)。

豆包工作协议并非稳定的公开 API，上游变化可能影响登录或调用。目录可见不保证账号有调用权限，余额和倍率也不是实时账单；请使用本人拥有或获授权的账号。

## 常见问题

<details>
<summary>安装后看不到设置页或模型？</summary>

确认插件已启用，查看 Harness 的加载错误，并按提示重启。Git 安装还需允许构建脚本。登录后在模型页同步目录、启用所需模型并保存；不要同时启用另一个注册同名 `doubao` provider 的插件。

</details>

<details>
<summary>登录需要豆包 API Key 吗？可以在远程服务器上登录吗？</summary>

本插件使用豆包「工作」账号的登录会话，不使用火山方舟 API Key。浏览器登录会在插件运行的机器上打开 Chrome / Edge，需要你操作该窗口；通过远程 Harness 页面访问，不会把登录窗口打开到访问者的电脑上。

</details>

<details>
<summary>会话过期、额度不足或模型调用失败怎么办？</summary>

先在账号页检查登录状态、工作模式权限与额度。会话过期或遇到验证时，重新添加该账号，在独立浏览器中完成登录或验证；额度不足时可手动切换有可用额度的账号。仍失败时查看诊断页，并附脱敏信息反馈。

</details>

<details>
<summary>本机数据保存在哪里？如何迁移账号？</summary>

默认保存在 `~/.config/dsh-doubao-dock/state.json`；设置 `APPDATA` 或 `XDG_CONFIG_HOME` 时使用相应配置目录，`DOUBAO_DOCK_HOME` 可指定独立目录。迁移账号可使用账号页的导出与导入功能。备份含明文登录凭据，接收机器仍需能访问豆包服务；过期会话需要重新登录。

</details>

## 开发与贡献

需要 Node.js `^22.19.0 || >=24.9.0` 和 pnpm `10.18.3`。在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm dev --demo
```

演示预览使用模拟账号和模拟上游，不消耗真实额度。环境准备、浏览器检查、截图更新与本地打包见[开发指南](docs/DEVELOPMENT.md)。

| 文档 | 内容 |
| --- | --- |
| [开发指南](docs/DEVELOPMENT.md) | 环境、预览、自动化检查与目录约定。 |
| [实现说明](docs/IMPLEMENTATION.md) | 协议适配、工具交接与验证边界。 |
| [上游支持项](docs/UPSTREAM-SUPPORT.zh.md) | 依赖豆包工作服务能力的后续接入方向与验收条件。 |
| [提交与版本约定](COMMITS.md) | 提交信息、生成产物与版本规则。 |
| [发布与插件索引](RELEASE.md) | npm 发布、发行检查与索引维护。 |
| [更新日志](CHANGELOG.md) | 各版本的重要变化。 |

欢迎在 [GitHub](https://github.com/Jensen0925/dsh-doubao-dock) 点个 Star，也欢迎通过 [Issues](https://github.com/Jensen0925/dsh-doubao-dock/issues) 或 Pull Request 反馈和改进。

## 许可证与致谢

采用 [MIT](LICENSE) 许可证。参考项目、第三方组件及其许可见[第三方组件与致谢](THIRD_PARTY_NOTICES.md)。

豆包、Doubao、字节跳动、DeepSeek 及 DeepSeek Harness 等名称和商标归各自权利人所有，仅用于说明兼容对象。
