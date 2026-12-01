---
'@hyperlane-xyz/midnight-sdk': patch
---

A new wallet's first Midnight command no longer stops on DUST. The signer
waits for new NIGHT to cover the DUST registration fee, for the wallet to sync
the registration, and then for DUST to cover a fee, each for up to about five
minutes. It fails with how long to wait, or asks for more NIGHT, only when that
is further off.
