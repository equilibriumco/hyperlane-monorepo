---
'@hyperlane-xyz/cli': patch
'@hyperlane-xyz/midnight-sdk': patch
---

On a Midnight chain that is not a local devnet, a command stops when
`HYPERLANE_KNOWN_ADDRESSES` is not set, instead of warning that the registry's
addresses were not checked, and when the list is for another Midnight chain
than one the registry serves. `core deploy` refuses a config without
`maxTransferAmount`, so night is not deployed with no limit by omission; `0`
still means no limit. Other protocols are not affected.
