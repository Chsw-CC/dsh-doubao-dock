# 提交与版本约定

[项目首页](README.md) · [开发指南](docs/DEVELOPMENT.md) · [发布流程](RELEASE.md)

## 普通提交

提交使用 Conventional Commits，按实际改动选择类型：

- `feat`：新增用户可见能力。
- `fix`：修复问题。
- `docs`：只修改文档。
- `test`：只修改测试。
- `refactor`、`perf`、`chore`：重构、性能改进或维护工作。

提交主题使用单行，最长 74 个字符。普通提交不修改版本号；新能力和修复先记录在 [CHANGELOG.md](CHANGELOG.md) 的「尚未发布」部分。

仓库不安装 Husky 或提交钩子，也没有提交信息检查脚本，提交者需自行核对主题。

## 提交前检查

在仓库根目录运行：

```sh
pnpm check

# 涉及界面或截图时
pnpm test:ui

# 检查改动、未跟踪文件与空白问题
git status --short
git diff --check
git diff
```

`pnpm check` 包括类型检查、离线测试、构建、发布元数据和包入口检查。正式浏览器入口是直接维护的 `client.js`；没有 `src/client.ts` 或 `build:client` 步骤。截图更新与安装包检查见[开发指南](docs/DEVELOPMENT.md)。

只暂存已核对的改动，再用 `git diff --cached` 检查最终提交内容。`dist/`、`test-results/`、预览会话与真实账号备份不应提交。演示截图可提交，需逐张确认不含真实身份或凭据。

## 发布提交

只有准备新发行时才升级版本：

```sh
node scripts/release.mjs X.Y.Z
```

将 `X.Y.Z` 替换为高于当前版本的新版本号，再将「尚未发布」的更新记录归入对应版本。发布提交使用 `chore: release vX.Y.Z`，标签与 `package.json` 的版本须一致。分支普通推送只运行 CI；npm 发布与发布后索引更新按 [RELEASE.md](RELEASE.md) 执行。
