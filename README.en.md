# Doubao Dock

**Bring Doubao Work to DeepSeek Harness.** Sign in to Doubao through a separate browser window, manage accounts, discover the current Work model menu and quota, and hand model tool requests to Harness for execution.

> This is an unofficial third-party plugin with no affiliation with Doubao, ByteDance, or DeepSeek.

[中文说明](README.md) · [Security](SECURITY.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Features

- **Separate browser sign-in:** Log in through a dedicated Chrome or Edge window without reading or modifying an existing Doubao client or browser profile.
- **Multiple accounts:** Keep verified accounts on your computer, rename them, switch between them, and remove them. Signing in to the same account again updates its existing session.
- **Live model discovery:** Read the models, actual model keys, usage multipliers, and reasoning levels visible to your account in the Doubao Work menu. Enable the models you want to use.
- **Streaming and tool handoff:** Receive Work responses and visible reasoning. Tool requests go to tools declared by Harness; the plugin does not run upstream commands directly.
- **Quota and diagnostics:** View account status and quota returned by the upstream service, and export redacted diagnostics without session credentials. An unknown quota stays unknown instead of appearing as zero.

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
npm ci
npm run check
npm pack
```

Install the generated `dsh-doubao-dock-0.1.0.tgz` in the plugin manager, or use a local project directory if your host supports it. Avoid enabling another plugin that registers the same `doubao` provider at the same time.

## Getting started

1. Open **Settings → Doubao → Accounts** and choose **Sign in to Doubao**. Chrome or Edge must be installed on your computer.
2. Sign in to Doubao in the new browser window. If the plugin still needs the Work request identity, switch to Doubao **Work** in that window and **send one message yourself**. The sign-in process does not send a message automatically.
3. Refresh the model catalog after signing in. Enable the models you need on the Models page and save the configuration.
4. Return to the Harness model picker and select a model under **Doubao Work**.

If the session expires or the service requests verification, complete verification in the separate browser or sign in again. The plugin does not bypass verification challenges, account permissions, or quota limits.

## Scope and limitations

- This version supports text workflows, visible reasoning, and Harness tool handoff. Image uploads, image generation, Doubao client CUA, and cloud computers are outside its current scope.
- Models come from the Doubao Work menu. Names, usage multipliers, and permissions may change. A visible model is not a guarantee that your account can always call it.
- **Test model** sends a real request and consumes Work allowance. Account checks and quota refreshes are read-only operations.
- Harness executes tool calls. The plugin only accepts host tools declared for the current turn, and Harness returns the actual results to subsequent context.
- The Doubao Work protocol is not a stable public API. Upstream changes, account restrictions, or risk challenges can interrupt sign-in or model requests.
- Only sign in to accounts you own or are authorized to use.
- Login sessions are stored in a local configuration file with owner-only permissions. The file is not encrypted with an OS keychain or DPAPI. Protect your system account and never share cookies or browser request identity data.

Sessions are stored at `~/.config/dsh-doubao-dock/state.json` by default. When `APPDATA` or `XDG_CONFIG_HOME` is set, the corresponding configuration directory is used. Set `DOUBAO_DOCK_HOME` to use a separate directory. See [Security](SECURITY.md) for details.

## Development and verification

Requires Node.js `^22.19.0 || >=24.9.0`. Host interfaces were checked against DeepSeek Harness `0.2.2-rc.5`; compatibility with every earlier version is not claimed.

```bash
npm ci
npm run check
```

Start the preview with simulated accounts and a mock upstream service:

```bash
npm run dev -- --demo
```

Demo mode uses temporary data and consumes no real allowance. Running `npm run dev` without demo mode uses a separate `.preview-data/` directory and does not read accounts from an installed copy of the plugin. Sign-in and model tests in that mode contact the Doubao service.

See the [English overview](docs/DETAIL.md), [Chinese overview](docs/DETAIL.zh.md), [implementation notes](docs/IMPLEMENTATION.md), and [third-party notices](THIRD_PARTY_NOTICES.md) for more information.
