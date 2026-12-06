---
'@hyperlane-xyz/midnight-sdk': patch
---

A Midnight command that signs no longer syncs the wallet from the start of the
chain each time. The signer saves the wallet's synced state in
`MIDNIGHT_STATE_DIR/wallet-state/`, readable by its owner only, and the next
command syncs only what is new. A file saved for another network or indexer,
at a block the indexer no longer has, or for other keys is passed over with
one line, and the wallet syncs from the start of the chain as before. The file
is removed when a command that started from it fails in the wallet's own part,
and kept for any other failure.
