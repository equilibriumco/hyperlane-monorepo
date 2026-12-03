---
'@hyperlane-xyz/midnight-sdk': patch
---

A Midnight transfer out or gas payment that the chain records as failed is
built again on the new state and sent again, like one the node refuses on
submit. On preview a call that loses to a newer state is not refused: it lands
as a failed transaction that paid its fee and moved nothing, and the send used
to stop there with an error.
