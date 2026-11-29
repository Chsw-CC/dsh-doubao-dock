# Doubao Dock · 豆包驿站

**将豆包「工作」模式接入 DeepSeek Harness。** 支持浏览器登录、多账号管理、模型目录与额度查询，并将模型的工具请求交由 Harness 执行。

> 第三方非官方插件，与豆包、字节跳动或 DeepSeek 无隶属关系。

[简体中文](README.md) · [English](README.en.md) · [安全说明](SECURITY.md) · [第三方组件与致谢](THIRD_PARTY_NOTICES.md)

## 功能一览

- **独立浏览器登录**：在单独的 Chrome 或 Edge 窗口登录，不读取或修改你已有的豆包客户端和浏览器配置。
- **多账号管理**：在本机保存多个已验证账号，可重命名、切换和移除；重新登录同一账号会更新已有会话。
- **账号导入导出**：可导出单个或全部账号的 JSON 备份；导入时通过只读请求验证登录状态并合并同一账号，验证失败的会话会跳过并提示原因。
- **签到暂时停用**：自动签到、批量签到和单账号签到均已关闭。如需领取签到奖励，请前往豆包官方客户端查看可用活动。
- **在线模型目录**：从豆包「工作」菜单读取当前账号可见的模型、真实模型 Key、倍率和推理档位；可逐个启用所需模型。
- **流式回复与工具交接**：传递工作模式的回复和可见思考。工具请求交给 Harness 已声明的工具执行，插件本身不直接运行上游命令。
- **额度与诊断**：查看上游返回的额度和账号状态，并提供不包含会话凭证的脱敏诊断信息。未知额度保持未知，不会显示为零。
- **对话积分浮层**：输入框右侧显示当前豆包账号的积分，点击可查看各账号余额、刷新全部账号、切换账号或进入设置。上游明确返回的未来 7 天内到期活动积分会单独提示，未获取的余额显示为 `—`。

### 设置页面

| 账号与额度 | 模型配置 |
| --- | --- |
| ![账号管理与额度示意](docs/assets/accounts-demo.png) | ![在线模型目录与推理档位示意](docs/assets/models-demo.png) |

| 暗色界面 | 窄屏布局 |
| --- | --- |
| ![豆包驿站暗色界面](docs/assets/dark-demo.png) | ![豆包驿站窄屏布局](docs/assets/mobile-demo.png) |

截图为界面演示，不代表特定账号的可用模型或额度。实际目录和额度以豆包服务对当前账号的返回为准。

## 安装

在 DeepSeek Harness 插件管理中从 GitHub 安装：

```bash
dsh plugin --profile YOUR_PROFILE add github:Jensen0925/dsh-doubao-dock
```

将 `YOUR_PROFILE` 替换为你实际使用的 profile。首次从 GitHub 安装时，宿主可能提示允许运行构建脚本；安装前请检查并信任代码来源。也可以在 Harness 插件管理器中搜索 **Doubao Dock**（插件市场收录后）。

手动构建本地安装包：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm pack
```

然后在插件管理器中安装生成的 `dsh-doubao-dock-0.1.1.tgz`，或按宿主支持的本地目录方式安装项目。不要同时启用另一个注册同名 `doubao` provider 的插件。

## 开始使用

1. 打开 **设置 → 豆包 → 账号**，选择“添加豆包账号”。本机需要安装 Chrome 或 Edge。
2. 在新打开的浏览器窗口中登录你的豆包账号。若页面提示还缺少工作请求身份，请切到豆包「工作」模式并在该窗口**手动发送一条消息**；登录流程不会自动发送消息。
3. 登录完成后刷新模型目录，在“模型”页勾选需要的模型，设置默认推理强度、思考开关和上下文长度，再保存配置。推理强度选项来自在线目录；图片输入目前暂不支持。
4. 回到 Harness 的模型选择器，选择 **豆包工作** 中的模型开始使用。

若会话过期或服务要求验证，请在独立浏览器中完成验证或重新登录。插件不会绕过验证码、账号权限或额度限制。

备份或迁移账号时，在“账号”页点击“导出全部”，或点击单个账号旁的“导出”；恢复时点击“导入账号”，选择 JSON 文件后自动校验并导入。每个文件最多 2 MiB、50 个账号。导入不会替换模型配置或当前已选账号。**备份包含 Cookie 等明文登录凭据，请勿分享或上传；过期的会话需要重新登录。**

## 支持范围与注意事项

- 当前支持文本工作流、可见思考内容和 Harness 工具交接。图片上传、生图、豆包客户端 CUA 与云电脑不在当前版本范围内。
- 模型目录来自豆包工作菜单。模型名称、倍率和权限可能变化；目录中可见不保证账号始终有调用权限。上下文预算和默认输出为插件配置值，不代表豆包模型的实际限制。
- 每个模型旁的“测试模型”可单独验证该模型；“测试启用模型”会依次测试所有已保存并启用的模型，并显示各自结果。测试会向豆包发送实际请求，可能消耗工作额度；账号检查和额度刷新是只读操作。
- 签到尚未完成真实浏览器会话领奖兼容性验证，目前不执行签到定时任务，并拒绝手动签到及重新启用自动签到的请求。已保存的账号和历史记录保留。
- 工具调用由 Harness 执行。插件只接受本轮已声明的宿主工具，真实工具结果由 Harness 返回到后续上下文。
- 豆包工作协议不是稳定的公开 API，上游更新、账号限制或风险挑战可能导致登录或请求失效。
- 登录会话以明文保存在本机配置文件中。插件在支持 POSIX 权限的系统上设置仅当前用户可访问的文件权限；Windows 上的访问权限取决于系统配置。文件没有使用系统钥匙串或 DPAPI 加密，请保护你的系统账号，不要分享 Cookie 或浏览器请求身份。

会话默认保存在 `~/.config/dsh-doubao-dock/state.json`。设置 `APPDATA` 或 `XDG_CONFIG_HOME` 时使用相应配置目录；`DOUBAO_DOCK_HOME` 可指定独立目录。详见 [安全说明](SECURITY.md)。

## 开发与验证

需要 Node.js `^22.19.0 || >=24.9.0` 和 pnpm `10.18.3`（已通过 `packageManager` 固定版本）。宿主接口按 DeepSeek Harness `0.2.2-rc.5` 核对，尚未声明与所有历史版本兼容。

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
```

启动带有模拟账号和模拟上游的预览界面：

```bash
pnpm dev --demo
```

演示模式使用临时数据，不消耗真实额度。普通 `pnpm dev` 使用独立的 `.preview-data/`，不会读取已安装插件的账号；登录和模型测试会访问豆包服务。

浏览器交互检查使用 Chrome 和模拟数据：

```bash
pnpm exec playwright install chrome
pnpm test:ui
```

### CI 与发布

推送分支或提交 Pull Request 后，GitHub Actions 会在 Node.js 22/24 上执行 `pnpm check`、检查安装包内容，并运行独立的 Chrome 界面检查。另一个检查任务使用 `bowenliang123/dsh-plugin-checker`，在 DeepSeek Harness `0.2.2-rc.5` 中验证插件安装与 bundle 注册。也可以在 Actions 页面手动触发 CI。检查通过的 `.tgz` 和 `SHA256SUMS` 会保存为工作流产物。

Release 参考 `bowenliang123/dsh-context`，通过 npm Trusted Publishing（OIDC）发布，不使用长期 npm token。首次启用前，在 npm 的 `dsh-doubao-dock` 包设置中添加 GitHub Actions Trusted Publisher：

| 字段 | 值 |
| --- | --- |
| Organization or user | `Jensen0925` |
| Repository | `dsh-doubao-dock` |
| Workflow filename | `release.yml`（只填文件名） |
| Environment name | 留空（工作流未设置 environment） |
| Allowed actions | 启用直接执行 `npm publish` |

新建 Trusted Publisher 后需在 2 天内成功发布一次；若已过期，需要删除后重新添加。没有这项 npm 侧配置时，OIDC 发布会失败。配置要求见 [npm Trusted Publishing 文档](https://docs.npmjs.com/trusted-publishers/)。

发布前更新 `package.json` 中的版本号，并同步 `src/service.ts` 的 `VERSION`、`src/protocol/host.ts` 的 User-Agent 版本、`client.js` 的备用显示版本及 README 中的安装包文件名。提交并推送后，再推送同名的 `v` 标签。例如将版本更新为 `0.1.1` 后：

```bash
git tag v0.1.1
git push origin v0.1.1
```

Release 工作流会禁用依赖缓存并重新运行完整 CI，确认标签与 `package.json` 版本一致，再将已校验的同一份 `.tgz` 发布到 npm，并生成 provenance。正式版使用 npm 的 `latest` 标签；`v0.2.0-rc.1` 等预发布版本使用 `next`，不会覆盖正式版。npm 发布成功后，工作流创建附带安装包、SHA256 校验文件和自动发布说明的 GitHub Release，预发布版本会标记为 Pre-release。GitHub 发布使用仓库自带的 `GITHUB_TOKEN`。

更多内容见 [英文项目简介](docs/DETAIL.md)、[中文详细说明](docs/DETAIL.zh.md)、[实现说明](docs/IMPLEMENTATION.md) 和 [第三方组件与致谢](THIRD_PARTY_NOTICES.md)。
