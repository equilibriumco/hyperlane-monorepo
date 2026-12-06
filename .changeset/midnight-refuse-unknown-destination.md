---
'@hyperlane-xyz/midnight-sdk': patch
'@hyperlane-xyz/sdk': patch
---

The Midnight token adapter refuses a transfer to a destination it has no chain
metadata for, instead of passing `unknown` as the destination's protocol. The
Midnight SDK's transfer builder refuses `unknown` too. Without the kind of
chain, an EVM recipient the destination cannot mint to would not be caught.

Other protocols are not affected.
