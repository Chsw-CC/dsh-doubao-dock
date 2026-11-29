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

将 `YOUR_PROFILE` 替换为你实际使用的 profile。也可以在 Harness 插件管理页输入 Git 仓库地址 `https://github.com/Jensen0925/dsh-doubao-dock.git`。Git 安装会通过 `prepare` 编译宿主模块；浏览器入口 `client.js` 已随源码提交。若宿主提示允许运行构建脚本，请检查代码来源，并在对应 profile 中允许后重试。npm 发布包已包含编译文件。

也可以在 Harness 插件管理页的安装入口输入 npm 包名 `dsh-doubao-dock`。单独运行 `npm install` 只会安装文件，不会启用插件。支持格式 1 自定义插件索引的 Harness 版本，可添加项目维护的索引：

```text
https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/main/market-index.json
```

索引固定到已发布的 npm 版本，发布时间来自 registry；它不代表官方或社区市场收录。完整说明见 [发布与插件索引](RELEASE.md)。

手动构建本地安装包前，请安装下文要求的 Node.js。若找不到 `corepack`（Node.js 25 起不再自带），先执行 `npm install --global corepack`：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm pack
```

然后在插件管理器中安装生成的 `dsh-doubao-dock-0.2.0.tgz`，或按宿主支持的本地目录方式安装项目。不要同时启用另一个注册同名 `doubao` provider 的插件。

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

需要 Node.js `^22.19.0 || >=24.9.0` 和 pnpm `10.18.3`（已通过 `packageManager` 固定版本）。若找不到 `corepack`，先执行 `npm install --global corepack`。宿主接口按 DeepSeek Harness `0.2.2-rc.5` 核对，尚未声明与所有历史版本兼容。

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

### 目录与产物约定

- `src/` 为插件服务源码，`client.js` 是宿主加载的浏览器入口，保留在根目录；`scripts/` 存放开发与检查脚本，`tests/` 存放自动化测试。
- `icons/` 存放插件图标；`docs/assets/` 只存放文档正式引用的演示截图，并在 `screenshots.json` 中登记。需要更新时运行 `pnpm test:ui --screenshots`。
- 临时预览截图和界面测试截图统一放在 `test-results/ui/`，不放在项目根目录。该目录由 Git 忽略，CI 失败截图也从这里收集。
- `dist/` 是构建产物；`.preview-data/` 是普通开发预览的独立本机数据，可能包含登录凭据。两者均由 Git 忽略，不应手动提交。

`pnpm check` 同时检查正式截图路径与资源是否存在，并拒绝根目录遗留的 `.preview-*.png`。

### CI 与发布

推送分支或提交 Pull Request 后，GitHub Actions 会在 Node.js 22/24 上执行 `pnpm check`、检查安装包内容，并运行独立的 Chrome 界面检查。另一个检查任务使用 `bowenliang123/dsh-plugin-checker`，在 DeepSeek Harness `0.2.2-rc.5` 中验证插件安装与 bundle 注册。也可以在 Actions 页面手动触发 CI。检查通过的 `.tgz` 和 `SHA256SUMS` 会保存为工作流产物。

发布与索引流程参考 `Jensen0925/dsh-codearts-dock`。普通提交和推送 `main` 只运行 CI；版本只在准备发行时由 `node scripts/release.mjs X.Y.Z` 统一升级。发布提交使用 `chore: release vX.Y.Z`，推送匹配的标签后才正式发布。手动运行 Release 默认只校验和打包；关闭 `dry_run` 时必须选择匹配的版本标签。

Release 工作流禁用依赖缓存、重新执行完整 CI，校验版本与标签、确认版本尚未发布，再通过 npm Trusted Publishing（OIDC）发布已校验的同一份 `.tgz`，附带 provenance。正式版使用 `latest`，预发布使用 `next`。npm 成功后才创建附带安装包、SHA256 和发布说明的 GitHub Release。首次 npm 授权需本人完成登录和 2FA，本地不保存发布令牌。

发布成功后运行 `node scripts/release.mjs --repin`，用 registry 中的版本和真实发布时间更新 `market-index.json`，再单独提交索引。完整首次授权、发布、重试和社区索引步骤见 [发布与插件索引](RELEASE.md)，版本规则见 [提交与版本规则](COMMITS.md)，本次变更见 [更新记录](CHANGELOG.md)。

更多内容见 [英文项目简介](docs/DETAIL.md)、[中文详细说明](docs/DETAIL.zh.md)、[实现说明](docs/IMPLEMENTATION.md) 和 [第三方组件与致谢](THIRD_PARTY_NOTICES.md)。
