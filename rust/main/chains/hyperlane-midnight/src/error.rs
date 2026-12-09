use hyperlane_core::ChainCommunicationError;

/// Errors produced by the `hyperlane-midnight` crate.
#[derive(Debug, thiserror::Error)]
pub enum HyperlaneMidnightError {
    /// Feature not implemented yet.
    #[error("Midnight: {0} not implemented yet")]
    NotImplemented(&'static str),

    /// Submitter path is unset.
    #[error("Midnight submitter path is not configured (set `toolkitPath` in the chain config)")]
    MissingSubmitterPath,

    /// Failed to spawn the submitter subprocess.
    #[error("failed to spawn submitter `{path}`: {source}")]
    SubmitterSpawn {
        /// Path that the agent attempted to spawn.
        path: String,
        /// Underlying I/O error.
        #[source]
        source: std::io::Error,
    },

    /// Submitter exited with a non-zero status code.
    #[error("submitter exited with status {status}; stderr: {stderr}")]
    SubmitterFailed {
        /// Process exit status.
        status: i32,
        /// Captured stderr.
        stderr: String,
    },

    /// Submitter did not exit within the wall-clock budget.
    #[error("submitter exceeded {elapsed_secs}s timeout (SIGKILLed)")]
    SubmitterTimeout {
        /// Wall-clock budget in seconds.
        elapsed_secs: u64,
    },

    /// Submitter stdout could not be parsed as JSON.
    #[error("submitter returned malformed JSON: {message} (raw: {raw})")]
    SubmitterMalformed {
        /// Parser error.
        message: String,
        /// Raw stdout.
        raw: String,
    },

    /// Submitter reported a structured error.
    #[error("submitter reported error: {kind}: {message}")]
    SubmitterReported {
        /// Short kind tag.
        kind: String,
        /// Human-readable message.
        message: String,
    },

    /// The submitter answered with a transaction the chain did not apply in
    /// full.
    #[error("transaction {tx_hash} landed but was not applied in full: the chain recorded it as {status}")]
    NotAppliedInFull {
        /// Hash of the transaction, as the submitter gave it.
        tx_hash: String,
        /// The recorded status.
        status: String,
    },

    /// Indexer GraphQL error.
    #[error("indexer GraphQL error: {0}")]
    IndexerGraphql(String),

    /// HTTP transport failure talking to the indexer, without the URL.
    #[error("indexer HTTP error: {0}")]
    IndexerHttp(reqwest::Error),

    /// JSON failure in the indexer client path.
    #[error("indexer JSON error: {0}")]
    IndexerJson(#[from] serde_json::Error),

    /// Failed to decode the contract ledger state served by the indexer.
    #[error("contract state decode error: {0}")]
    StateDecode(String),

    /// The contract holds no validator set for a message's origin.
    #[error("the Midnight contract holds no validator set for origin domain {0}: its validators were never set, or were removed")]
    NoValidatorSet(u32),

    /// The node's JSON-RPC endpoint failed or refused a read.
    #[error("node RPC error: {0}")]
    NodeRpc(String),

    /// The indexer's dispatch events do not hash to what the node holds.
    #[error("indexer and node disagree: {0}")]
    IndexerNodeMismatch(String),

    /// The indexer's dispatch events are not one unbroken run of nonces.
    #[error("indexer dispatch events out of sequence: {0}")]
    DispatchSequence(String),

    /// Catch-all.
    #[error("{0}")]
    Other(String),
}

// reqwest names the URL in its errors, and an indexer URL can carry a token.
impl From<reqwest::Error> for HyperlaneMidnightError {
    fn from(err: reqwest::Error) -> Self {
        Self::IndexerHttp(err.without_url())
    }
}

impl From<HyperlaneMidnightError> for ChainCommunicationError {
    fn from(value: HyperlaneMidnightError) -> Self {
        ChainCommunicationError::from_other(value)
    }
}
