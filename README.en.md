# Doubao Dock

**Bring Doubao Work to DeepSeek Harness.** Sign in to Doubao through a separate browser window, manage accounts, discover the current Work model menu and quota, and hand model tool requests to Harness for execution.

> This is an unofficial third-party plugin with no affiliation with Doubao, ByteDance, or DeepSeek.

[中文说明](README.md) · [Security](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Features

- **Separate browser sign-in:** Log in through a dedicated Chrome or Edge window without reading or modifying an existing Doubao client or browser profile.
- **Multiple accounts:** Keep verified accounts on your computer, rename them, switch between them, and remove them. Signing in to the same account again updates its existing session.
- **Account import and export:** Export one or all accounts as a JSON backup. Imports verify sign-in status through read-only requests, merge matching accounts, and skip sessions that fail verification with an explanation.
- **Check-in temporarily disabled:** Automatic, batch, and individual check-in are unavailable. Open the official Doubao client to check for available check-in rewards.
- **Live model discovery:** Read the models, actual model keys, usage multipliers, and reasoning levels visible to your account in the Doubao Work menu. Enable the models you want to use.
- **Streaming and tool handoff:** Receive Work responses and visible reasoning. Tool requests go to tools declared by Harness; the plugin does not run upstream commands directly.
- **Quota and diagnostics:** View account status and quota returned by the upstream service, and copy redacted diagnostics without session credentials. An unknown quota stays unknown instead of appearing as zero.
- **Credits beside the composer:** View the current Doubao account's credits beside the message input. Open the panel to check balances, refresh all accounts, switch accounts, or open settings. Promotional credits explicitly reported as expiring within the next seven days are shown separately; unavailable balances appear as `—`.

### Settings preview

| Accounts and quota | Model settings |
| --- | --- |
| ![Account management and quota demo](docs/assets/accounts-demo.png) | ![Model catalog and reasoning settings demo](docs/assets/models-demo.png) |

| Dark theme | Narrow layout |
| --- | --- |
| ![Doubao Dock dark theme demo](docs/assets/dark-demo.png) | ![Doubao Dock narrow layout demo](docs/assets/mobile-demo.png) |

These screenshots use demo data. They do not represent a particular account's available models or allowance. The actual catalog and quota depend on what the Doubao service returns for your account.

## Installation

Install from GitHub through DeepSeek Harness:

```bash
dsh plugin --profile YOUR_PROFILE add github:Jensen0925/dsh-doubao-dock
```

Replace `YOUR_PROFILE` with your actual profile name. On the first GitHub installation, Harness may ask you to allow build scripts; review and trust the source before allowing them. You can also search for **Doubao Dock** in the Harness plugin manager once it is listed in the marketplace.

To build a local installation package:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm pack
```

Install the generated `dsh-doubao-dock-0.1.1.tgz` in the plugin manager, or use a local project directory if your host supports it. Avoid enabling another plugin that registers the same `doubao` provider at the same time.

## Getting started

The plugin settings currently use Chinese labels; translations are included below.

1. Open **Settings → 豆包 → 账号 (Accounts)** and choose **添加豆包账号 (Add Doubao account)**. Chrome or Edge must be installed on your computer.
2. Sign in to Doubao in the new browser window. If the plugin still needs the Work request identity, switch to Doubao **Work** in that window and **send one message yourself**. The sign-in process does not send a message automatically.
3. Refresh the model catalog after signing in. On the **模型 (Models)** tab, check the models you need, choose their default reasoning level, thinking setting, and context length, then save. Reasoning levels come from the live catalog; image input is currently unavailable.
4. Return to the Harness model picker and select a model under **豆包工作 (Doubao Work)**.

If the session expires or the service requests verification, complete verification in the separate browser or sign in again. The plugin does not bypass verification challenges, account permissions, or quota limits.

To back up or migrate accounts, choose **导出全部 (Export all)** on the Accounts page or **导出 (Export)** beside an individual account. Choose **导入账号 (Import accounts)** and select a JSON file to validate and import its accounts immediately. Each file supports up to 2 MiB and 50 accounts. Imports preserve model configuration and the currently selected account. **Backups contain plain-text login credentials, including cookies. Do not share or upload them; expired sessions require signing in again.**

## Scope and limitations

- This version supports text workflows, visible reasoning, and Harness tool handoff. Image uploads, image generation, Doubao client CUA, and cloud computers are outside its current scope.
- Models come from the Doubao Work menu. Names, usage multipliers, and permissions may change. A visible model is not a guarantee that your account can always call it. The context budget and default output length are plugin settings, not the actual limits of the Doubao model.
- **测试模型 (Test model)** on each model checks that model individually. **测试启用模型 (Test enabled models)** checks all saved, enabled models in sequence and shows each result. Tests send real requests and may consume Work allowance. Account checks and quota refreshes are read-only operations.
- Real reward claiming with browser sessions has not been verified. Check-in timers do not run, and manual claims and attempts to enable automatic check-in are rejected. Saved accounts and historical records are retained.
- Harness executes tool calls. The plugin only accepts host tools declared for the current turn, and Harness returns the actual results to subsequent context.
- The Doubao Work protocol is not a stable public API. Upstream changes, account restrictions, or risk challenges can interrupt sign-in or model requests.
- Only sign in to accounts you own or are authorized to use.
- Login sessions are stored in plain text in a local configuration file. On systems that support POSIX permissions, the plugin restricts access to the current user; access on Windows depends on the system configuration. The file is not encrypted with an OS keychain or DPAPI. Protect your system account and never share cookies or browser request identity data.

Sessions are stored at `~/.config/dsh-doubao-dock/state.json` by default. When `APPDATA` or `XDG_CONFIG_HOME` is set, the corresponding configuration directory is used. Set `DOUBAO_DOCK_HOME` to use a separate directory. See [Security](SECURITY.md) for details.

## Development and verification

Requires Node.js `^22.19.0 || >=24.9.0` and pnpm `10.18.3` (pinned through `packageManager`). Host interfaces were checked against DeepSeek Harness `0.2.2-rc.5`; compatibility with every earlier version is not claimed.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
```

Start the preview with simulated accounts and a mock upstream service:

```bash
pnpm dev --demo
```

Demo mode uses temporary data and consumes no real allowance. Running `pnpm dev` without demo mode uses a separate `.preview-data/` directory and does not read accounts from an installed copy of the plugin. Sign-in and model tests in that mode contact the Doubao service.

Run the browser interaction checks with Chrome and simulated data:

```bash
pnpm exec playwright install chrome
pnpm test:ui
```

### CI and releases

Branch pushes and pull requests run `pnpm check` on Node.js 22/24, verify the installation archive, and run a separate Chrome UI smoke test in GitHub Actions. Another job uses `bowenliang123/dsh-plugin-checker` to verify plugin installation and bundle registration against DeepSeek Harness `0.2.2-rc.5`. CI can also be started manually from the Actions page. The verified `.tgz` and `SHA256SUMS` are retained as workflow artifacts.

Following `bowenliang123/dsh-context`, releases publish through npm Trusted Publishing (OIDC) without a long-lived npm token. Before enabling it, add a GitHub Actions Trusted Publisher in the npm settings for `dsh-doubao-dock`:

| Field | Value |
| --- | --- |
| Organization or user | `Jensen0925` |
| Repository | `dsh-doubao-dock` |
| Workflow filename | `release.yml` (filename only) |
| Environment name | Leave blank (the workflow does not set an environment) |
| Allowed actions | Enable direct `npm publish` |

A new Trusted Publisher must complete a successful publish within 2 days. Delete and recreate it if it expires. OIDC publishing will fail until this npm-side configuration is in place. See the [npm Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/) for configuration requirements.

To release, update the version in `package.json` and synchronize `VERSION` in `src/service.ts`, the User-Agent version in `src/protocol/host.ts`, the fallback display version in `client.js`, and the installation archive filename in both READMEs. Commit and push these changes, then push a matching `v` tag. For example, after updating the version to `0.1.1`:

```bash
git tag v0.1.1
git push origin v0.1.1
```

The release workflow disables dependency caching and reruns the full CI, verifies that the tag matches the package version, and publishes the same verified `.tgz` to npm with provenance. Stable releases use npm's `latest` tag; pre-releases such as `v0.2.0-rc.1` use `next` without replacing the stable version. After npm publishing succeeds, it creates a GitHub Release with the installation archive, SHA256 checksums, and generated release notes. Pre-release versions are marked accordingly. GitHub publishing uses the repository's built-in `GITHUB_TOKEN`.

See the [English overview](docs/DETAIL.md), [Chinese overview](docs/DETAIL.zh.md), [implementation notes](docs/IMPLEMENTATION.md), and [third-party notices](THIRD_PARTY_NOTICES.md) for more information.
