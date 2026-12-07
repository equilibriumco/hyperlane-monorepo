use std::time::Duration;

use hyperlane_core::U256;
use url::Url;

/// How long a delivery, announcement or balance read may run in the submitter
/// before it is killed, unless `MIDNIGHT_SUBMIT_TIMEOUT_SECS` says otherwise.
/// Hours, since each syncs the wallet first and a sync from the start of the
/// chain grows with the chain.
pub const DEFAULT_SUBMIT_TIMEOUT: Duration = Duration::from_secs(4 * 60 * 60);

/// Midnight connection configuration.
#[derive(Clone, Debug)]
pub struct ConnectionConf {
    /// GraphQL URL for the Midnight indexer.
    pub indexer_graphql_url: Url,
    /// JSON-RPC URL of a Midnight node (the chain config's first `rpcUrls`
    /// entry, http(s) or ws(s)). The merkle tree reads cross-check the
    /// indexer's contract state against its state at its finalized block;
    /// `None` turns the check off.
    pub node_rpc_url: Option<Url>,
    /// Path to the handle submitter binary.
    pub toolkit_path: Option<String>,
    /// The gas a delivery on this chain is reported to cost, in the origin
    /// IGP's gas unit, so the fee-quoting gas payment policy can hold a
    /// message to its payment. Zero (the default) reports no estimate, and a
    /// relayer with that policy does not start on it.
    pub delivery_gas: U256,
    /// How long a `submit`, `announce` or `balance` call may run.
    pub submit_timeout: Duration,
    /// The Midnight network this chain is, the chain config's
    /// `midnightNetworkId`. Unset is taken as a real network.
    pub network_id: Option<String>,
}

/// The network id of a local devnet. Its addresses change with every reset,
/// so it is the one network an agent may run on without a known address list.
const LOCAL_DEVNET_NETWORK_ID: &str = "undeployed";

impl ConnectionConf {
    /// Construct a new `ConnectionConf`. Validators and threshold are not
    /// configured here; the ISM reads them from chain state.
    pub fn new(
        indexer_graphql_url: Url,
        node_rpc_url: Option<Url>,
        toolkit_path: Option<String>,
    ) -> Self {
        Self {
            indexer_graphql_url,
            node_rpc_url,
            toolkit_path,
            delivery_gas: U256::zero(),
            submit_timeout: DEFAULT_SUBMIT_TIMEOUT,
            network_id: None,
        }
    }

    /// Set the Midnight network id.
    pub fn with_network_id(mut self, network_id: Option<String>) -> Self {
        self.network_id = network_id;
        self
    }

    /// Whether this chain is a local devnet.
    pub fn is_local_devnet(&self) -> bool {
        self.network_id.as_deref() == Some(LOCAL_DEVNET_NETWORK_ID)
    }

    /// Set the reported delivery gas.
    pub fn with_delivery_gas(mut self, delivery_gas: U256) -> Self {
        self.delivery_gas = delivery_gas;
        self
    }

    /// Set how long `submit` and `announce` may run.
    pub fn with_submit_timeout(mut self, submit_timeout: Duration) -> Self {
        self.submit_timeout = submit_timeout;
        self
    }
}
