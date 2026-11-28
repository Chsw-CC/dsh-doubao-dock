# Doubao Dock

Unofficial Doubao **Work-mode account** connector for DeepSeek Harness. Sign in with your own account in a dedicated Chrome/Edge profile, discover the live Work model menu, select models and reasoning levels, inspect quota, and hand eligible tool requests to Harness.

This is a session-based integration, not a Volcengine Ark API key provider. Work API changes, account restrictions and risk challenges may require signing in again or a plugin update. Model tests consume your account's Work allowance. Cookie sessions are stored locally in an owner-only plaintext file, not OS-encrypted storage. No existing Doubao/browser profile is read or modified.

See README.md for installation, development preview, limitations and verification scope. The main implementation references are MIT-licensed dsh-connect-doubao (Work protocol) and dsh-codearts-dock (settings layout).
