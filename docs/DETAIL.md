# Doubao Dock

Unofficial connector for using your own Doubao **Work** account in DeepSeek Harness. Sign in through a separate Chrome or Edge window, manage multiple accounts, discover the live Work model menu and quota, and hand declared tool requests to Harness for execution.

This is a session-based integration, not a Volcengine Ark API key provider. Work API changes, account restrictions and risk challenges may require signing in again or a plugin update. Model tests consume your account's Work allowance. Cookie sessions are stored locally in an owner-only plaintext file, not OS-encrypted storage. No existing Doubao/browser profile is read or modified.

See README.md for installation, development preview, limitations and verification scope. The main implementation references are MIT-licensed dsh-connect-doubao (Work protocol) and dsh-codearts-dock (settings layout).
