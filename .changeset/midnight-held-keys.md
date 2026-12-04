---
'@hyperlane-xyz/midnight-sdk': patch
'@hyperlane-xyz/cli': patch
---

`hyperlane warp midnight` hands a Midnight deployment's keys to the people who
hold them. Committee members make their maintenance keys and sign maintenance
updates on their own machines, the deploy host replaces each contract's
committee with their keys, and ownership moves to an owner id the new owner
made with their own wallet. Any wallet with DUST submits an update two members
signed.
