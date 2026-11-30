# 提交与版本约定

提交标题采用 `type: 简短说明`，需要限定范围时使用 `type(scope): 简短说明`。标题描述提交后的实际变化；说明使用中文或英文均可，同一提交保持一致。

| 类型 | 用途 | 示例 |
| --- | --- | --- |
| `feat` | 用户可用的新功能 | `feat: add account backup import and export` |
| `fix` | 修复行为错误 | `fix: preserve model drafts after login refresh` |
| `docs` | 文档、说明和文档截图 | `docs: refresh Doubao settings screenshots` |
| `test` | 测试用例和测试辅助代码 | `test: cover account import concurrency` |
| `refactor` | 保持行为的代码调整 | `refactor: share quota response handling` |
| `build` | 依赖、构建和打包配置 | `build: pin pnpm for reproducible installs` |
| `ci` | GitHub Actions 工作流 | `ci: validate releases before OIDC publishing` |
| `chore` | 版本准备、索引更新等维护 | `chore: release v0.2.1` |

一个提交应能独立解释和审核。功能调整连同相应测试提交，文档与实现保持一致；不要在版本准备提交中夹带尚未核对的功能改动。破坏已有使用方式的调整，在正文中说明影响和迁移办法；标题可使用 `!` 标识。

## 提交前

```bash
git status --short
git diff --check
git diff
pnpm check
```

涉及浏览器交互时运行 `pnpm test:ui`。更新文档正式截图时运行 `pnpm test:ui --screenshots`，并逐张查看 `docs/assets/` 输出。临时截图保存在忽略的 `test-results/ui/` 中。

发布提交前还需打包并检查实际归档：

```bash
pnpm pack
node scripts/check-archive.mjs dsh-doubao-dock-0.2.2.tgz
```

归档检查覆盖必需文件、包名版本、临时文件路径及常见文本凭据模式；截图中的真实账号或私人信息仍需人工逐张核对。

逐项暂存后查看 `git diff --cached`，确认不含账号状态文件、账号 JSON 备份、`.preview-data/`、浏览器配置、登录凭据或测试临时产物。`dist/` 是构建产物，不作为源码提交。

## 版本与发布提交

本次版本为 `0.2.2`：优化模型列表中启用选项的选中状态样式。它不表示已验证所有真实豆包账号、模型或平台兼容性。

发布准备使用 `node scripts/release.mjs 0.2.2`，同步各处版本后维护 [CHANGELOG.md](CHANGELOG.md)。标准提交和带注释的标签为：

```bash
git commit -m "chore: release v0.2.2"
git tag -a v0.2.2 -m "v0.2.2"
```

推送标签会启动发布，完整操作顺序见 [RELEASE.md](RELEASE.md)。标签必须指向已检查的发布提交，名称等于 `v` 加 `package.json` 的版本，不移动、删除重建或强推已有发布标签。此前发布的 `v0.2.1` 与失败的 `v0.1.1` 均保留记录；本次使用新的 `v0.2.2`。

npm 发布成功后，用 `node scripts/release.mjs --repin` 更新索引，再单独提交：

```bash
git commit -m "chore: repin index for v0.2.2"
```

发布提交、Git 标签、npm 版本与发布后索引提交按此顺序推进。更新索引不需要重新发布同一 npm 版本，也不需要移动已发布标签。
