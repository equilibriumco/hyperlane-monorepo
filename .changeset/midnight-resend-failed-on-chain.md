---
'@hyperlane-xyz/midnight-sdk': patch
---

A Midnight transfer out or gas payment that the chain records as failed is
built again on the new state and sent again, like one the node refuses on
submit. On preprod a call that loses to a newer state is not refused: it lands
as a failed transaction that paid its fee and moved nothing, and the send used
to stop there with an error.

A Midnight wallet's DUST registration is read back from the indexer once sent.
The signer stops with the status the chain recorded unless the registration
was applied in full, and also when the indexer does not show it within five
minutes.
