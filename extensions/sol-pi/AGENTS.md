# SoL-Pi maintenance

Before changing ObservationPack or syncing with upstream, read the local decision and rollback instructions in the 2026-12-15 section of [README_EN.md](README_EN.md) on collapsing large results early by tool. When changing the policy, update both the English and Chinese docs and the tests together. Run `node tests/run-global.mjs` from this directory to verify the changes.
