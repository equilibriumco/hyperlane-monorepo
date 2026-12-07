---
'@hyperlane-xyz/cli': patch
'@hyperlane-xyz/midnight-sdk': patch
'@hyperlane-xyz/sdk': patch
---

On a Midnight chain that is not a local devnet, a command stops when
`HYPERLANE_KNOWN_ADDRESSES` is not set, instead of warning that the registry's
addresses were not checked, and when the list is for another Midnight chain
than one the registry serves. `core deploy` refuses a config without
`maxTransferAmount`, so night is not deployed with no limit by omission; `0`
still means no limit. A night deploy through the Midnight SDK refuses such a
config too, and chain metadata that gives NIGHT other decimals than 6, which
night would seal. The Midnight IGP refuses, at deploy and at `hook apply`, a
gas price and exchange rate that price a delivery of 100,000 gas and its
overhead under 0.000001 or over 10,000 NIGHT, which is a rate at the wrong
scale.

The Midnight SDK's transfer builder takes the destination's protocol in
`destinationProtocol` and refuses to build without it. Toward an EVM chain it
refuses a recipient whose first 12 bytes are not zero, which the destination
cannot mint to. The Midnight token adapter passes the protocol from the chain
metadata.

Other protocols are not affected.
