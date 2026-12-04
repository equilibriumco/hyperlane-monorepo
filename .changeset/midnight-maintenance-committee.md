---
'@hyperlane-xyz/midnight-sdk': patch
---

Every Midnight contract deploy now ends by handing the contract's maintenance
authority to a committee with a threshold of two, so no single key can replace
a verifier key or the authority. The deploy always samples that committee: the
deploy key plus two sampled keys, saved together in `owner-state.json`. The
operator then hands it to the holders' own keys with
`hyperlane warp midnight replace-committee`. The deploy reads the authority
back and fails if it is not the committee it set.
