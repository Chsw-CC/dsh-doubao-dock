<div align="center">

<img src="icons/dsh-doubao-dock-256.png" width="96" alt="Doubao Dock icon" />

# Doubao Dock · 豆包驿站

**Bring Doubao Work models to DeepSeek Harness.**

Browser sign-in · Multiple accounts · Model settings and tests · Credits in chat

[![npm version](https://img.shields.io/npm/v/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![npm downloads](https://img.shields.io/npm/dt/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![GitHub stars](https://img.shields.io/github/stars/Jensen0925/dsh-doubao-dock?style=flat&logo=github)](https://github.com/Jensen0925/dsh-doubao-dock/stargazers)
[![CI](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml/badge.svg)](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[简体中文](README.md) · English

[Install and update](#install-and-update) · [Quick start](#quick-start) · [Features](#features) · [FAQ](#faq) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/Jensen0925/dsh-doubao-dock/issues)

</div>

Use your own Doubao Work account to select models in Harness, receive streaming replies and visible reasoning, and hand tool calls to Harness for execution. The plugin connects directly to the host's model picker without a separate proxy service.

> An unofficial third-party plugin with no affiliation with Doubao, ByteDance, or the operators of DeepSeek / DeepSeek Harness. A valid account with Work access is required. Model calls and tests may consume Work allowance. See [Security](SECURITY.md).

## Screenshots

| Accounts and credits | Model settings and tests |
| :---: | :---: |
| [![Multiple accounts, balances, and backups](docs/assets/accounts-demo.png)](docs/assets/accounts-demo.png) | [![Live model catalog, reasoning settings, and tests](docs/assets/models-demo.png)](docs/assets/models-demo.png) |

Screenshots show the standalone development preview with demo data; click to view full size. Actual models, multipliers, balances, and availability depend on what Doubao returns for your account.

<details>
<summary>Show dark theme and narrow layout</summary>

![Doubao Dock dark theme](docs/assets/dark-demo.png)

<img src="docs/assets/mobile-demo.png" width="390" alt="Doubao Dock account management on a narrow screen" />

</details>

## Install and update

Before installing, you need:

- **DeepSeek Harness** with third-party bundle support. Host interfaces were checked against `0.2.2-rc.5`; see the [compatibility notes (Chinese)](docs/DEVELOPMENT.md#环境准备).
- A Doubao account with access to **Work mode**.
- **Chrome or Edge on the computer running the plugin**, to open the separate sign-in window.

### Install in Harness

Open the installation entry in the plugin manager, enter the npm package name, and follow the prompts to install and enable it:

```text
dsh-doubao-dock
```

The npm release includes compiled files. Check for updates in the plugin manager and restart if prompted by the host.

<details>
<summary>Other options: CLI, Git, offline package, and custom index</summary>

**CLI:** If the Harness CLI is configured, run the commands below. Replace `web` with your actual profile:

```sh
# Install
dsh plugin --profile web add dsh-doubao-dock

# Update to the latest release
dsh plugin --profile web update dsh-doubao-dock@latest
```

**Git:** Enter the repository URL in the plugin manager:

```text
https://github.com/Jensen0925/dsh-doubao-dock.git
```

Git installations compile locally. If the host asks you to allow build scripts, allow them in the relevant profile and retry.

**Offline package:** Download `dsh-doubao-dock-0.2.0.tgz` from [GitHub Releases](https://github.com/Jensen0925/dsh-doubao-dock/releases), verify it against `SHA256SUMS` from the same release, and install it through the host's local package installation entry.

**Custom index:** Harness versions supporting format 1 custom plugin indexes can add this project's index under **插件 → 发现 (Plugins → Discover)**:

```text
https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/main/market-index.json
```

The index points to published npm packages. See the [publishing guide (Chinese)](RELEASE.md#给使用者) for more installation and index details.

</details>

Install through the Harness plugin manager or CLI. Running `npm install` alone does not enable the plugin in the host.

## Quick start

The settings interface uses Chinese labels.

1. **Sign in:** Open **设置 → 豆包 → 账号 (Settings → Doubao → Accounts)**, choose **添加豆包账号 (Add Doubao account)**, and complete sign-in in the separate browser window.
2. **Choose models:** Open **模型 (Models)** and review the catalog synced after sign-in. If it has not loaded, choose **同步在线目录 (Sync live catalog)**. Enable the models you want, adjust their settings, and select **保存模型配置 (Save model settings)**.
3. **Start chatting:** Return to your conversation and select a model under **豆包工作 · Doubao Work** in the model picker.

> **Still waiting after sign-in?** If the plugin reports a missing Work request identity, switch to Doubao **Work mode** in the browser window it opened, **send one message yourself**, and return to the plugin to wait for verification. The sign-in flow does not send that message for you.

## Features

### Accounts and backups

Use **账号 (Accounts)** to add, rename, switch, or remove accounts, and check sign-in status and available allowance. Sign-in uses a separate Chrome / Edge profile without reading or modifying your existing browser or Doubao client profiles. Signing in to the same user again updates the existing session.

Export one account or all accounts, or import a JSON backup created by this plugin. Imports verify identities through read-only requests, merge matching users, and report each result. Each file supports up to **2 MiB / 50 accounts**. Backups transfer accounts only, without model settings or quota data. If accounts already exist, imports preserve the current selection.

**Backups contain unencrypted login credentials, including cookies. Do not share or upload them.** Expired sessions require signing in again.

### Model settings and tests

Use **模型 (Models)** to search by name or key, filter enabled or reasoning models, and review the credit multipliers returned by the catalog.

| Setting | What it does |
| --- | --- |
| Enabled models | Choose which models appear in the Harness model picker. |
| Thinking | Request thinking on or off, subject to the model's support. |
| Default reasoning level | Choose from the levels provided by the live catalog. |
| Context length | Adjust the context budget used by the plugin. |

Changes remain drafts until you choose **保存模型配置 (Save model settings)**. Context budgets and default output lengths are plugin settings, rather than guarantees of the upstream model's actual limits.

After saving, use **测试模型 (Test model)** to check one model, or **测试启用模型 (Test enabled models)** to test enabled models in sequence and view each result and duration. **Model tests send real requests and may consume Work allowance.** Account checks and credit refreshes use read-only endpoints without sending model conversations.

### Credits in a conversation

The entry to the right of the message input shows the current account's credits. Open it to view balances across accounts, refresh all accounts, switch manually, or open settings. Promotional credits explicitly reported as expiring within the next **seven days** are shown separately. Unavailable balances appear as `—`.

You choose the account manually. The plugin does not switch accounts when allowance runs out or a request fails, and it does not automatically resend failed requests.

### Activity and diagnostics

**活动记录 (Activity)** keeps the latest 200 local operation results across restarts. Filter by result, refresh, or clear the records. They do not contain cookies, device parameters, or conversation content.

**诊断 (Diagnostics)** summarizes plugin, account, and model status and lets you copy redacted diagnostics. When reporting an issue, include the Harness version, plugin version, reproduction steps, and diagnostic information.

## Supported scope and notes

- **Supported:** Text workflows, streaming replies, visible reasoning, and Harness tool handoff. Harness handles tool execution and approval; the plugin passes requests and results for tools declared in the current turn.
- **Unavailable:** Image input, image generation, Doubao client CUA, and cloud computers.
- **Check-in is temporarily disabled:** Automatic, batch, and individual check-in are unavailable. Check the official Doubao client for activities.
- **Locally stored sessions:** Session files and account backups are unencrypted. See [Security](SECURITY.md) for permissions and data handling boundaries.

The Doubao Work protocol is not a stable public API. Upstream changes may affect sign-in or model calls. A listed model does not guarantee account access, and balances and multipliers are not a live bill. Use accounts you own or are authorized to access.

## FAQ

<details>
<summary>Why are the settings page or models missing after installation?</summary>

Check that the plugin is enabled, inspect Harness loading errors, and restart if prompted. Git installations also need permission to run build scripts. After signing in, sync the catalog, enable the models you need, and save. Avoid enabling another plugin that registers the same `doubao` provider.

</details>

<details>
<summary>Do I need a Doubao API key? Can I sign in on a remote server?</summary>

This plugin uses the browser session of a Doubao Work account, rather than a Volcengine Ark API key. Sign-in opens Chrome / Edge on the machine running the plugin, and you need to interact with that window. Accessing a remote Harness page does not open the sign-in window on the visitor's computer.

</details>

<details>
<summary>What if a session expires, allowance runs out, or a model request fails?</summary>

First check sign-in status, Work permissions, and allowance on the Accounts page. If the session expires or verification is required, add the account again and complete sign-in or verification in the separate browser. If allowance runs out, manually switch to an account with available allowance. If the problem persists, check Diagnostics and include redacted information in your report.

</details>

<details>
<summary>Where is local data stored? How do I migrate accounts?</summary>

The default location is `~/.config/dsh-doubao-dock/state.json`. If `APPDATA` or `XDG_CONFIG_HOME` is set, the corresponding configuration directory is used; `DOUBAO_DOCK_HOME` can specify a separate directory. Use account export and import to migrate accounts. Backups contain unencrypted login credentials, the destination machine still needs access to Doubao, and expired sessions require signing in again.

</details>

## Development and contribution

You need Node.js `^22.19.0 || >=24.9.0` and pnpm `10.18.3`. Run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm dev --demo
```

The demo preview uses simulated accounts and a mock upstream service without consuming real allowance. See the [development guide (Chinese)](docs/DEVELOPMENT.md) for setup, browser checks, screenshot updates, and local packaging.

| Document | Contents |
| --- | --- |
| [Development guide (Chinese)](docs/DEVELOPMENT.md) | Setup, preview, automated checks, and directory conventions. |
| [Implementation notes](docs/IMPLEMENTATION.md) | Protocol adaptation, tool handoff, and verification boundaries. |
| [Commit and version rules](COMMITS.md) | Commit messages, generated artifacts, and versioning. |
| [Publishing and plugin indexes](RELEASE.md) | npm publishing, release checks, and index maintenance. |
| [Changelog](CHANGELOG.md) | Changes in each version. |

Give the project a Star on [GitHub](https://github.com/Jensen0925/dsh-doubao-dock), and share feedback and improvements through [Issues](https://github.com/Jensen0925/dsh-doubao-dock/issues) or a pull request.

## License and acknowledgments

Licensed under [MIT](LICENSE). See [Third-party notices and acknowledgments](THIRD_PARTY_NOTICES.md) for reference projects, dependencies, and their licenses.

Doubao, 字节跳动 / ByteDance, DeepSeek, and DeepSeek Harness names and trademarks belong to their respective owners and are used only to identify compatible services.
