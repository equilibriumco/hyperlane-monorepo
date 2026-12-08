---
'@hyperlane-xyz/cli': patch
---

`core deploy` on Midnight writes `index.from` into each registry's own copy of
the chain's metadata. It wrote the merged copy into every registry, so endpoint
URLs from a later registry, such as ones with an endpoint token in them, were
copied into the main registry's files.
