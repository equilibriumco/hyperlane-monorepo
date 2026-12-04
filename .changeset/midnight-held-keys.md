---
'@hyperlane-xyz/midnight-sdk': patch
'@hyperlane-xyz/cli': patch
---

`hyperlane warp midnight` hands a Midnight deployment's keys to the people who
hold them. Committee members make their maintenance keys and sign maintenance
updates on their own machines. The deploy host builds an update that replaces
each contract's committee with their keys, every new member signs it to show
they hold their key, and the host sends it once all have. Ownership moves to
an owner id the new owner made with their own wallet. Any wallet with DUST
submits an update two members signed, and every new key too when it replaces
the committee.
