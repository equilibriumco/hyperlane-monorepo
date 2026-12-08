---
'@hyperlane-xyz/midnight-sdk': patch
---

Kept an endpoint token in the indexer's subscription URL and out of the saved
wallet state. Blockfrost's Midnight endpoints take the project token as
`?project_id=<token>`: the subscription URL is now built from the parsed URL,
so the token stays in the query instead of ending up before `/ws`, and the
saved wallet state and its messages show the indexer's query as `***`.
