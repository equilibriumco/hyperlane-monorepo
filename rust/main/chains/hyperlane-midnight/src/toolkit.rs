use std::ffi::OsString;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

use hyperlane_core::{ChainResult, HyperlaneMessage, H160, H256, H512, U256};

use crate::display_url::hide_urls;
use crate::HyperlaneMidnightError;

const DELIVERED_TIMEOUT: Duration = Duration::from_secs(30);
const STORAGE_LOCATIONS_TIMEOUT: Duration = Duration::from_secs(60);
const DRY_RUN_TIMEOUT: Duration = Duration::from_secs(60);

/// Matches the contract's `Bytes<480>` location buffer.
pub const MAX_STORAGE_LOCATION_LEN: usize = 480;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitRequest<'a> {
    pub op: &'static str,
    pub contract_address: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub message: WireMessage<'a>,
    pub metadata: WireMetadata,
    pub is_contract_recipient: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMessage<'a> {
    pub version: u8,
    /// Origin-chain dispatch nonce (decimal string for JS BigInt safety).
    pub nonce: String,
    pub origin: u32,
    pub sender: String,
    pub destination: u32,
    pub recipient: String,
    pub body: String,
    /// Avoids cloning the body bytes during serialization.
    #[serde(skip)]
    pub _marker: std::marker::PhantomData<&'a HyperlaneMessage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMetadata {
    pub merkle_tree_hook: String,
    pub root: String,
    pub index: u32,
    /// Validator signatures, forwarded unpadded. The submitter pads the
    /// on-chain vector by repeating slot 0.
    pub signatures: Vec<String>,
}

/// Same message and metadata as `submit`, minus the node and proof endpoints:
/// no transaction is built.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DryRunHandleRequest<'a> {
    pub op: &'static str,
    pub contract_address: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub message: WireMessage<'a>,
    pub metadata: WireMetadata,
    pub is_contract_recipient: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DryRunResponse {
    #[serde(default)]
    pub ok: Option<bool>,
    #[serde(default)]
    pub error: Option<SubmitError>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitResponse {
    #[serde(default)]
    pub tx_hash: Option<String>,
    /// What the chain recorded for the transaction.
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub block_height: Option<u64>,
    #[serde(default)]
    pub fee_specks: Option<String>,
    #[serde(default)]
    pub error: Option<SubmitError>,
}

#[derive(Debug, Deserialize)]
pub struct SubmitError {
    pub kind: String,
    pub message: String,
}

// The sidecar hides URLs in its messages; this holds to that for any sidecar.
impl From<SubmitError> for HyperlaneMidnightError {
    fn from(error: SubmitError) -> Self {
        Self::SubmitterReported {
            kind: error.kind,
            message: hide_urls(&error.message),
        }
    }
}

/// JSON payload for the `balance` op. The sidecar reads its own wallet;
/// `address`, when set, must match that wallet's Bech32m unshielded address.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceRequest<'a> {
    pub op: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceResponse {
    #[serde(default)]
    pub address: Option<String>,
    #[serde(default)]
    pub night_micro: Option<String>,
    #[serde(default)]
    pub dust_specks: Option<String>,
    #[serde(default)]
    pub error: Option<SubmitError>,
}

#[derive(Debug, Clone)]
pub struct WalletBalances {
    pub address: String,
    pub night_micro: U256,
    pub dust_specks: U256,
}

/// Read the sidecar wallet's balances. Costs a wallet sync inside the
/// subprocess, so callers should cache. A wallet with no saved state syncs
/// from the start of the chain, as before a delivery, so the read gets the
/// same time limit.
pub async fn query_wallet_balance(
    ctx: &ToolkitContext,
    address: Option<&str>,
) -> ChainResult<WalletBalances> {
    let request = BalanceRequest {
        op: "balance",
        address,
    };
    let raw = run_submitter(ctx, &request, ctx.submit_timeout).await?;
    let response: BalanceResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    let malformed = |what: &str| HyperlaneMidnightError::SubmitterMalformed {
        message: format!("missing or invalid `{what}` in balance response"),
        raw: truncate(&raw, 1024),
    };
    let wallet_address = response.address.ok_or_else(|| malformed("address"))?;
    let night_micro = response
        .night_micro
        .as_deref()
        .and_then(|s| U256::from_dec_str(s).ok())
        .ok_or_else(|| malformed("nightMicro"))?;
    let dust_specks = response
        .dust_specks
        .as_deref()
        .and_then(|s| U256::from_dec_str(s).ok())
        .unwrap_or_default();

    Ok(WalletBalances {
        address: wallet_address,
        night_micro,
        dust_specks,
    })
}

/// What the chain records for a transaction it applied in full.
const APPLIED_IN_FULL: &str = "SucceedEntirely";

/// A hash alone does not say the transaction did anything: the chain can
/// record one as failed, or as applied in part. Only an answer that names a
/// full success counts as executed.
fn check_applied_in_full(
    status: Option<&str>,
    tx_hash: &str,
    raw: &str,
) -> Result<(), HyperlaneMidnightError> {
    match status {
        Some(APPLIED_IN_FULL) => Ok(()),
        Some(status) => Err(HyperlaneMidnightError::NotAppliedInFull {
            tx_hash: tx_hash.to_string(),
            status: status.to_string(),
        }),
        None => Err(HyperlaneMidnightError::SubmitterMalformed {
            message: "missing `status` in response".to_string(),
            raw: truncate(raw, 1024),
        }),
    }
}

#[derive(Debug)]
pub struct ToolkitOutcome {
    /// Transaction hash (Midnight 32 bytes packed into the low end of H512).
    pub transaction_id: H512,
    pub executed: bool,
    /// DUST paid, in specks; `None` when the submitter omits the field.
    pub fee_specks: Option<U256>,
}

#[derive(Debug, Clone)]
pub struct ToolkitContext {
    pub binary_path: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub submit_timeout: Duration,
}

impl ToolkitContext {
    /// Build the sidecar context from the chain config.
    pub fn from_conf(conf: &crate::ConnectionConf) -> Self {
        Self {
            binary_path: conf.toolkit_path.clone().unwrap_or_default(),
            indexer_graphql_url: conf.indexer_graphql_url.to_string(),
            indexer_ws_url: derive_ws_url(&conf.indexer_graphql_url),
            submit_timeout: conf.submit_timeout,
        }
    }
}

fn derive_ws_url(http: &url::Url) -> String {
    let mut ws = http.clone();
    let scheme = match http.scheme() {
        "https" => "wss",
        _ => "ws",
    };
    let _ = ws.set_scheme(scheme);
    let path = ws.path().to_string();
    if !path.ends_with("/ws") {
        ws.set_path(&format!("{path}/ws"));
    }
    ws.to_string()
}

pub async fn submit_handle(
    ctx: &ToolkitContext,
    request: &SubmitRequest<'_>,
) -> ChainResult<ToolkitOutcome> {
    let raw = run_submitter(ctx, request, ctx.submit_timeout).await?;
    let response: SubmitResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    let tx_hash = response
        .tx_hash
        .ok_or_else(|| HyperlaneMidnightError::SubmitterMalformed {
            message: "missing `txHash` in response".to_string(),
            raw: truncate(&raw, 1024),
        })?;
    check_applied_in_full(response.status.as_deref(), &tx_hash, &raw)?;

    let fee_specks = response
        .fee_specks
        .as_deref()
        .and_then(|s| U256::from_dec_str(s).ok());

    Ok(ToolkitOutcome {
        transaction_id: parse_tx_hash(&tx_hash, &raw)?,
        executed: true,
        fee_specks,
    })
}

fn parse_tx_hash(hex_input: &str, raw: &str) -> Result<H512, HyperlaneMidnightError> {
    let trimmed = hex_input.strip_prefix("0x").unwrap_or(hex_input);
    let bytes = hex::decode(trimmed).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
        message: format!("invalid txHash hex: {err}"),
        raw: truncate(raw, 1024),
    })?;

    if bytes.len() > 64 {
        return Err(HyperlaneMidnightError::SubmitterMalformed {
            message: format!("txHash too long: {} bytes", bytes.len()),
            raw: truncate(raw, 1024),
        });
    }
    // Right-aligned into the H512, matching the H256 -> H512 widening the
    // event indexers use, so `h512_to_h256` accepts either form.
    let mut buf = [0u8; 64];
    buf[64 - bytes.len()..].copy_from_slice(&bytes);
    Ok(H512::from(buf))
}

/// The sidecar's output as an error carries it: URLs hidden, then cut to at
/// most `max` bytes.
fn truncate(s: &str, max: usize) -> String {
    let shown = hide_urls(s);
    if shown.len() <= max {
        shown
    } else {
        let mut out = shown[..shown.floor_char_boundary(max)].to_string();
        out.push_str("…[truncated]");
        out
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IsDeliveredRequest {
    pub op: &'static str,
    pub contract_address: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub message_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IsDeliveredResponse {
    #[serde(default)]
    pub delivered: Option<bool>,
    #[serde(default)]
    pub error: Option<SubmitError>,
}

pub async fn query_delivered(
    ctx: &ToolkitContext,
    contract_address: H256,
    message_id: H256,
) -> ChainResult<bool> {
    let request = IsDeliveredRequest {
        op: "isDelivered",
        // Midnight contract addresses are bare hex; the SDK throws on a
        // leading `0x`. Hyperlane addresses carry one everywhere else, so the
        // prefix is stripped only at this seam.
        contract_address: format!("{contract_address:x}"),
        indexer_graphql_url: ctx.indexer_graphql_url.clone(),
        indexer_ws_url: ctx.indexer_ws_url.clone(),
        message_id: format!("0x{message_id:x}"),
    };

    let raw = run_submitter(ctx, &request, DELIVERED_TIMEOUT).await?;
    let response: IsDeliveredResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    response
        .delivered
        .ok_or_else(|| HyperlaneMidnightError::SubmitterMalformed {
            message: "missing `delivered` boolean in response".to_string(),
            raw: truncate(&raw, 1024),
        })
        .map_err(Into::into)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnounceRequest {
    pub op: &'static str,
    pub contract_address: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub validator: String,
    /// `0x`-prefixed hex of the whole zero-padded `Bytes<480>` buffer — the
    /// exact bytes the validator signed over, since the on-chain digest hashes
    /// the padding too.
    pub storage_location: String,
    pub signature: String,
    /// `0x`-prefixed 64-byte secp256k1 public-key body (X_be || Y_be, no 0x04
    /// SEC1 tag), recovered off-chain. Compact has no in-circuit ecrecover, so
    /// the `announce` circuit derives the validator address from the pubkey.
    pub pubkey: String,
}

/// Submit an `announce` write tx. Both the padded location buffer and the
/// recovered pubkey are validated before spawning the subprocess, so the
/// on-chain asserts never fire on input catchable here.
pub async fn announce_tx(
    ctx: &ToolkitContext,
    contract_address: H256,
    validator: H160,
    storage_location: &str,
    signature: &[u8],
    pubkey: &[u8],
) -> ChainResult<ToolkitOutcome> {
    let bytes = storage_location.as_bytes();
    if bytes.len() != MAX_STORAGE_LOCATION_LEN {
        return Err(HyperlaneMidnightError::Other(format!(
            "announce: storage location must be the padded {MAX_STORAGE_LOCATION_LEN}-byte buffer, got {} bytes",
            bytes.len()
        ))
        .into());
    }
    if bytes[0] == 0 {
        return Err(
            HyperlaneMidnightError::Other("announce: empty storage location".to_string()).into(),
        );
    }
    // A trailing NUL must survive so off-chain readers can trim the padding.
    if bytes[MAX_STORAGE_LOCATION_LEN - 1] != 0 {
        return Err(HyperlaneMidnightError::Other(
            "announce: storage location fills the padded buffer with no trailing NUL".to_string(),
        )
        .into());
    }
    if pubkey.len() != 64 {
        return Err(HyperlaneMidnightError::Other(format!(
            "announce: pubkey must be the 64-byte X_be||Y_be body, got {} bytes",
            pubkey.len()
        ))
        .into());
    }

    let request = AnnounceRequest {
        op: "announce",
        // See `query_delivered` — Midnight rejects `0x` on contract addresses.
        contract_address: format!("{contract_address:x}"),
        indexer_graphql_url: ctx.indexer_graphql_url.clone(),
        indexer_ws_url: ctx.indexer_ws_url.clone(),
        validator: format!("0x{validator:x}"),
        storage_location: format!("0x{}", hex::encode(bytes)),
        signature: format!("0x{}", hex::encode(signature)),
        pubkey: format!("0x{}", hex::encode(pubkey)),
    };

    let raw = run_submitter(ctx, &request, ctx.submit_timeout).await?;
    let response: SubmitResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    let tx_hash = response
        .tx_hash
        .ok_or_else(|| HyperlaneMidnightError::SubmitterMalformed {
            message: "missing `txHash` in response".to_string(),
            raw: truncate(&raw, 1024),
        })?;
    check_applied_in_full(response.status.as_deref(), &tx_hash, &raw)?;

    let fee_specks = response
        .fee_specks
        .as_deref()
        .and_then(|s| U256::from_dec_str(s).ok());

    Ok(ToolkitOutcome {
        transaction_id: parse_tx_hash(&tx_hash, &raw)?,
        executed: true,
        fee_specks,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageLocationsRequest {
    pub op: &'static str,
    pub contract_address: String,
    pub indexer_graphql_url: String,
    pub indexer_ws_url: String,
    pub validators: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageLocationsResponse {
    #[serde(default)]
    pub locations: Option<Vec<Vec<String>>>,
    #[serde(default)]
    pub error: Option<SubmitError>,
}

pub async fn query_storage_locations(
    ctx: &ToolkitContext,
    contract_address: H256,
    validators: &[H160],
) -> ChainResult<Vec<Vec<String>>> {
    let request = StorageLocationsRequest {
        op: "getStorageLocations",
        // See `query_delivered` — Midnight rejects `0x` on contract addresses.
        contract_address: format!("{contract_address:x}"),
        indexer_graphql_url: ctx.indexer_graphql_url.clone(),
        indexer_ws_url: ctx.indexer_ws_url.clone(),
        validators: validators.iter().map(|v| format!("0x{v:x}")).collect(),
    };

    let raw = run_submitter(ctx, &request, STORAGE_LOCATIONS_TIMEOUT).await?;
    let response: StorageLocationsResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    let locations =
        response
            .locations
            .ok_or_else(|| HyperlaneMidnightError::SubmitterMalformed {
                message: "missing `locations` in response".to_string(),
                raw: truncate(&raw, 1024),
            })?;

    if locations.len() != validators.len() {
        return Err(HyperlaneMidnightError::SubmitterMalformed {
            message: format!(
                "expected {} location lists, got {}",
                validators.len(),
                locations.len()
            ),
            raw: truncate(&raw, 1024),
        }
        .into());
    }

    // The read op already trims at the first NUL, but trim again here: the
    // validator compares this against its own unpadded location and would
    // re-announce forever if padding leaked through.
    let trimmed = locations
        .into_iter()
        .map(|per_validator| {
            per_validator
                .into_iter()
                .map(|loc| loc.split('\0').next().unwrap_or("").to_string())
                .collect()
        })
        .collect();

    Ok(trimmed)
}

/// What Node needs to start the sidecar, beyond the sidecar's own settings.
const SIDECAR_RUNTIME_VARS: [&str; 6] = [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
];

/// The agent's variables the sidecar is started with: its own `MIDNIGHT_*`
/// settings, the seed among them, the proof timeout, and what Node needs to
/// start. The rest of the agent's environment, the agent's own keys included,
/// stays out of the sidecar and of everything it starts.
fn sidecar_env(
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> impl Iterator<Item = (OsString, OsString)> {
    vars.filter(|(key, _)| {
        key.to_str().is_some_and(|key| {
            key.starts_with("MIDNIGHT_")
                || key == "PROOF_TIMEOUT_MS"
                || SIDECAR_RUNTIME_VARS.contains(&key)
        })
    })
}

async fn run_submitter<R: Serialize>(
    ctx: &ToolkitContext,
    request: &R,
    timeout: Duration,
) -> ChainResult<String> {
    if ctx.binary_path.is_empty() {
        return Err(HyperlaneMidnightError::MissingSubmitterPath.into());
    }

    let payload = serde_json::to_vec(request).map_err(HyperlaneMidnightError::from)?;

    let mut child: Child = Command::new(&ctx.binary_path)
        .env_clear()
        .envs(sidecar_env(std::env::vars_os()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|source| HyperlaneMidnightError::SubmitterSpawn {
            path: ctx.binary_path.clone(),
            source,
        })?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&payload).await.map_err(|source| {
            HyperlaneMidnightError::SubmitterSpawn {
                path: ctx.binary_path.clone(),
                source,
            }
        })?;
        stdin
            .shutdown()
            .await
            .map_err(|source| HyperlaneMidnightError::SubmitterSpawn {
                path: ctx.binary_path.clone(),
                source,
            })?;
    }

    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(source)) => {
            return Err(HyperlaneMidnightError::SubmitterSpawn {
                path: ctx.binary_path.clone(),
                source,
            }
            .into());
        }
        Err(_elapsed) => {
            return Err(HyperlaneMidnightError::SubmitterTimeout {
                elapsed_secs: timeout.as_secs(),
            }
            .into());
        }
    };

    if !output.status.success() {
        return Err(HyperlaneMidnightError::SubmitterFailed {
            status: output.status.code().unwrap_or(-1),
            stderr: hide_urls(&String::from_utf8_lossy(&output.stderr)),
        }
        .into());
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Build the wire-format message shared by the `submit` and `dryRunHandle`
/// payloads. Only the contract address is bare hex; everything else keeps its
/// `0x` prefix.
fn wire_message(message: &HyperlaneMessage) -> WireMessage<'_> {
    WireMessage {
        version: message.version,
        nonce: message.nonce.to_string(),
        origin: message.origin,
        sender: format!("0x{:x}", message.sender),
        destination: message.destination,
        recipient: format!("0x{:x}", message.recipient),
        body: format!("0x{}", hex::encode(&message.body)),
        _marker: std::marker::PhantomData,
    }
}

pub fn build_request<'a>(
    contract_address: H256,
    ctx: &ToolkitContext,
    message: &'a HyperlaneMessage,
    metadata: WireMetadata,
    is_contract_recipient: bool,
) -> SubmitRequest<'a> {
    SubmitRequest {
        op: "submit",
        // See `query_delivered` — Midnight rejects `0x` on contract addresses.
        contract_address: format!("{contract_address:x}"),
        indexer_graphql_url: ctx.indexer_graphql_url.clone(),
        indexer_ws_url: ctx.indexer_ws_url.clone(),
        message: wire_message(message),
        metadata,
        is_contract_recipient,
    }
}

/// Build a `DryRunHandleRequest` mirroring `build_request`, so the dry run
/// executes exactly what `process` would submit.
pub fn build_dry_run_request<'a>(
    contract_address: H256,
    ctx: &ToolkitContext,
    message: &'a HyperlaneMessage,
    metadata: WireMetadata,
    is_contract_recipient: bool,
) -> DryRunHandleRequest<'a> {
    DryRunHandleRequest {
        op: "dryRunHandle",
        contract_address: format!("{contract_address:x}"),
        indexer_graphql_url: ctx.indexer_graphql_url.clone(),
        indexer_ws_url: ctx.indexer_ws_url.clone(),
        message: wire_message(message),
        metadata,
        is_contract_recipient,
    }
}

/// `Err` means the message would revert on-chain, or the submitter failed.
pub async fn dry_run_handle(
    ctx: &ToolkitContext,
    request: &DryRunHandleRequest<'_>,
) -> ChainResult<()> {
    let raw = run_submitter(ctx, request, DRY_RUN_TIMEOUT).await?;
    let response: DryRunResponse =
        serde_json::from_str(&raw).map_err(|err| HyperlaneMidnightError::SubmitterMalformed {
            message: err.to_string(),
            raw: truncate(&raw, 1024),
        })?;

    if let Some(error) = response.error {
        return Err(HyperlaneMidnightError::from(error).into());
    }

    if response.ok == Some(true) {
        Ok(())
    } else {
        Err(HyperlaneMidnightError::SubmitterMalformed {
            message: "dryRunHandle response missing both `ok` and `error`".to_string(),
            raw: truncate(&raw, 1024),
        }
        .into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cross_boundary_tests::StubSubmitter;

    #[test]
    fn sidecar_env_keeps_its_own_settings_and_drops_the_rest() {
        let vars = [
            ("MIDNIGHT_RELAYER_SEED", "seed"),
            ("MIDNIGHT_INDEXER_URL", "http://indexer"),
            ("PROOF_TIMEOUT_MS", "900000"),
            ("PATH", "/usr/bin"),
            ("HOME", "/home/relayer"),
            ("HYP_CHAINS_SEPOLIA_SIGNER_KEY", "0xkey"),
            ("AWS_SECRET_ACCESS_KEY", "secret"),
            ("HYP_DB", "/db"),
        ]
        .map(|(k, v)| (OsString::from(k), OsString::from(v)));

        let kept: Vec<String> = sidecar_env(vars.into_iter())
            .map(|(k, _)| k.into_string().unwrap())
            .collect();

        assert_eq!(
            kept,
            [
                "MIDNIGHT_RELAYER_SEED",
                "MIDNIGHT_INDEXER_URL",
                "PROOF_TIMEOUT_MS",
                "PATH",
                "HOME"
            ]
        );
    }

    #[test]
    fn derive_ws_url_appends_ws_path_and_swaps_scheme() {
        let http = url::Url::parse("http://indexer.local/api/v3/graphql").unwrap();
        assert_eq!(derive_ws_url(&http), "ws://indexer.local/api/v3/graphql/ws");

        let https = url::Url::parse("https://indexer.example/graphql").unwrap();
        assert_eq!(derive_ws_url(&https), "wss://indexer.example/graphql/ws");

        // Blockfrost takes its project token in the query.
        let token = url::Url::parse("https://indexer.example/api/v0?project_id=abc").unwrap();
        assert_eq!(
            derive_ws_url(&token),
            "wss://indexer.example/api/v0/ws?project_id=abc"
        );
    }

    #[test]
    fn balance_response_parses_and_validates() {
        let ok: BalanceResponse = serde_json::from_str(
            r#"{"address":"mn_addr_test1qxy","nightMicro":"123456","dustSpecks":"789"}"#,
        )
        .unwrap();
        assert_eq!(ok.address.as_deref(), Some("mn_addr_test1qxy"));
        assert_eq!(ok.night_micro.as_deref(), Some("123456"));
        assert_eq!(ok.dust_specks.as_deref(), Some("789"));

        let err: BalanceResponse =
            serde_json::from_str(r#"{"error":{"kind":"internal","message":"address mismatch"}}"#)
                .unwrap();
        assert!(err.error.is_some());
    }

    fn ctx() -> ToolkitContext {
        ToolkitContext {
            binary_path: "/bin/false".to_string(),
            indexer_graphql_url: "http://indexer/graphql".to_string(),
            indexer_ws_url: "ws://indexer/graphql".to_string(),
            submit_timeout: crate::DEFAULT_SUBMIT_TIMEOUT,
        }
    }

    fn metadata() -> WireMetadata {
        WireMetadata {
            merkle_tree_hook: "0x00".to_string(),
            root: "0x11".to_string(),
            index: 7,
            signatures: vec!["0x22".to_string(); 2],
        }
    }

    #[test]
    fn build_request_serializes_to_expected_shape() {
        let message = HyperlaneMessage {
            version: 3,
            nonce: 42,
            origin: 5,
            sender: H256::from_low_u64_be(0xAB),
            destination: 1234,
            recipient: H256::from_low_u64_be(0xCD),
            body: vec![0u8; 64],
        };
        let request = build_request(
            H256::from_low_u64_be(1),
            &ctx(),
            &message,
            metadata(),
            false,
        );
        let json = serde_json::to_string(&request).unwrap();
        assert!(json.contains("\"op\":\"submit\""));
        assert!(json.contains("\"version\":3"));
        assert!(json.contains("\"nonce\":\"42\""));
        assert!(json.contains("\"isContractRecipient\":false"));
        assert!(json.contains("\"signatures\":[\"0x22\","));
    }

    #[tokio::test]
    async fn missing_submitter_path_short_circuits() {
        let mut ctx = ctx();
        ctx.binary_path.clear();
        let message = HyperlaneMessage::default();
        let request = build_request(H256::zero(), &ctx, &message, metadata(), false);
        let err = submit_handle(&ctx, &request).await.unwrap_err();
        let display = format!("{err}");
        assert!(display.contains("not configured") || display.contains("toolkitPath"));
    }

    #[tokio::test]
    async fn empty_stdout_maps_to_malformed_error() {
        let stub = StubSubmitter::silent();
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();
        let message = HyperlaneMessage::default();
        let request = build_request(H256::zero(), &ctx, &message, metadata(), false);
        let err = submit_handle(&ctx, &request).await.unwrap_err();
        let msg = format!("{err:?}").to_lowercase();
        assert!(msg.contains("malformed") || msg.contains("eof") || msg.contains("expected"));
    }

    #[tokio::test]
    async fn storage_locations_length_mismatch_is_malformed() {
        // The results are mapped to validators positionally, so a short
        // `locations` array must error rather than silently misalign.
        // Two validators requested below, but only one location list back.
        let stub = StubSubmitter::always_returns(r#"{"locations":[["s3://only-one"]]}"#);
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();

        let validators = vec![H160::repeat_byte(0x11), H160::repeat_byte(0x22)];
        let err = query_storage_locations(&ctx, H256::from_low_u64_be(0xabcd), &validators)
            .await
            .unwrap_err();

        let msg = format!("{err}");
        assert!(
            msg.contains("expected 2 location lists, got 1"),
            "unexpected error: {msg}"
        );
    }

    #[tokio::test]
    async fn timeout_elapses_and_kills_child() {
        let mut ctx = ctx();
        ctx.binary_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/slow-submitter.sh"
        )
        .to_owned();
        let payload = serde_json::json!({"op": "submit"});

        let started = std::time::Instant::now();
        let err = run_submitter(&ctx, &payload, Duration::from_millis(100))
            .await
            .unwrap_err();
        let elapsed = started.elapsed();

        assert!(elapsed < Duration::from_secs(2));
        let display = format!("{err}");
        assert!(display.contains("timeout") || display.contains("SIGKILL"));
    }

    fn sample_message() -> HyperlaneMessage {
        HyperlaneMessage {
            version: 3,
            nonce: 42,
            origin: 5,
            sender: H256::from_low_u64_be(0xAB),
            destination: 1234,
            recipient: H256::from_low_u64_be(0xCD),
            body: vec![0u8; 64],
        }
    }

    #[test]
    fn build_dry_run_request_serializes_to_expected_shape() {
        let msg = sample_message();
        let request =
            build_dry_run_request(H256::from_low_u64_be(1), &ctx(), &msg, metadata(), false);
        let json = serde_json::to_string(&request).unwrap();
        assert!(json.contains("\"op\":\"dryRunHandle\""));
        assert!(json.contains("\"version\":3"));
        assert!(json.contains("\"isContractRecipient\":false"));
        // No tx is built, so the proof endpoint is absent.
        assert!(!json.contains("proofServerUrl"));
    }

    #[tokio::test]
    async fn dry_run_ok_response_is_ok() {
        let stub = StubSubmitter::always_returns("{\"ok\":true}");
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();
        let msg = sample_message();
        let request = build_dry_run_request(H256::zero(), &ctx, &msg, metadata(), false);
        let result = dry_run_handle(&ctx, &request).await;
        assert!(result.is_ok(), "expected Ok, got {result:?}");
    }

    // A revert must carry the kind and message through, since the relayer turns
    // that into `ErrorEstimatingGas` and backs off.
    #[tokio::test]
    async fn dry_run_error_response_maps_to_submitter_reported() {
        let stub = StubSubmitter::always_returns(
            "{\"error\":{\"kind\":\"contractRevert\",\"message\":\"Mailbox: bad version\"}}",
        );
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();
        let msg = sample_message();
        let request = build_dry_run_request(H256::zero(), &ctx, &msg, metadata(), false);
        let err = dry_run_handle(&ctx, &request).await.unwrap_err();
        let display = format!("{err}");
        assert!(
            display.contains("contractRevert"),
            "unexpected error: {display}"
        );
        assert!(
            display.contains("bad version"),
            "unexpected error: {display}"
        );
    }

    // What the agent keeps from a sidecar shows no endpoint token, wherever
    // the sidecar put it.
    #[tokio::test]
    async fn sidecar_output_shows_no_url_token() {
        let token = "preprodSecret1";
        let msg = sample_message();

        let stub = StubSubmitter::always_returns(
            "{\"error\":{\"kind\":\"rpcUnreachable\",\"message\":\"indexer https://i.test/api?project_id=preprodSecret1 cannot be reached\"}}",
        );
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();
        let request = build_dry_run_request(H256::zero(), &ctx, &msg, metadata(), false);
        let err = format!("{:?}", dry_run_handle(&ctx, &request).await.unwrap_err());
        assert!(!err.contains(token), "token in: {err}");
        assert!(
            err.contains("https://i.test/api?***"),
            "unexpected error: {err}"
        );

        let stub =
            StubSubmitter::always_returns("not json https://i.test/api?project_id=preprodSecret1");
        ctx.binary_path = stub.binary_path().to_owned();
        let err = format!("{:?}", dry_run_handle(&ctx, &request).await.unwrap_err());
        assert!(!err.contains(token), "token in: {err}");

        ctx.binary_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/failing-submitter.sh"
        )
        .to_owned();
        let err = format!("{:?}", dry_run_handle(&ctx, &request).await.unwrap_err());
        assert!(!err.contains(token), "token in: {err}");
        assert!(
            err.contains("wss://rpc.test/?***"),
            "unexpected error: {err}"
        );
    }

    // The op always sends one or the other, so this only fires on drift.
    #[tokio::test]
    async fn dry_run_missing_ok_and_error_is_malformed() {
        let stub = StubSubmitter::always_returns("{}");
        let mut ctx = ctx();
        ctx.binary_path = stub.binary_path().to_owned();
        let msg = sample_message();
        let request = build_dry_run_request(H256::zero(), &ctx, &msg, metadata(), false);
        let err = dry_run_handle(&ctx, &request).await.unwrap_err();
        let display = format!("{err:?}").to_lowercase();
        assert!(
            display.contains("missing") || display.contains("malformed"),
            "unexpected error: {display}"
        );
    }
}
