# Doubao Dock

Bring Doubao **Work** to DeepSeek Harness. Sign in through a separate browser window to manage accounts, discover models, check quota, and hand model tool requests to Harness for execution.

Add, rename, switch, or remove accounts, and export or import account backups. Backups contain plain-text login credentials, including cookies, and must be kept private. A credits panel beside the message input lets you check balances, refresh credits, switch accounts, or open settings. Unavailable balances appear as `—`.

Choose models and review their credit multipliers on the Models tab. Set the default reasoning level, thinking setting, and context length, then save to apply your changes. Models and reasoning levels come from the Doubao Work service; availability depends on your account's permissions. The context budget and default output length are plugin settings rather than the model's actual limits. Model tests send real requests and may consume Work allowance.

Sign-in requires Chrome or Edge on your computer and uses a separate browser profile without reading or modifying existing browser or Doubao client profiles. If Work request identity information is still missing after sign-in, the plugin prompts you to switch to **Work** in that window and send one message yourself. This version supports text, visible reasoning, and Harness tool handoff. Image input, image generation, Doubao client CUA, and cloud computers are not currently supported.

Automatic, batch, and individual check-in are temporarily disabled. Open the official Doubao client to check for available check-in rewards.

Copy diagnostics without login credentials from the Diagnostics tab. Login sessions are stored in plain text on your computer. Account permissions, verification requirements, and quota limits remain under Doubao's control. This is an unofficial plugin with no affiliation with Doubao, ByteDance, or DeepSeek.

See the [README](../README.en.md) for installation and development, [Security](../SECURITY.md) for data handling, and [Third-party notices](../THIRD_PARTY_NOTICES.md) for reference projects and licenses.
