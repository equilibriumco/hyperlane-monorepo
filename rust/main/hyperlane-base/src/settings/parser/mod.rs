//! This module is responsible for parsing the agent's settings.
//!
//! The correct settings shape is defined in the TypeScript SDK metadata. While the exact shape
//! and validations it defines are not applied here, we should mirror them.
//! ANY CHANGES HERE NEED TO BE REFLECTED IN THE TYPESCRIPT SDK.

use std::{
    collections::{HashMap, HashSet},
    default::Default,
    ops::Add,
    time::Duration,
};

use convert_case::{Case, Casing};
use eyre::{eyre, Context};
use itertools::Itertools;
use serde::Deserialize;
use serde_json::Value;
use url::Url;

use hyperlane_core::matching_list::MatchingList;

use h_cosmos::RawCosmosAmount;
use hyperlane_core::{
    cfg_unwrap_all, config::*, metrics::agent::decimals_by_protocol, HyperlaneDomain,
    HyperlaneDomainProtocol, HyperlaneDomainTechnicalStack, IndexMode, NativeToken, ReorgPeriod,
    SubmitterType, H256,
};

use crate::settings::{
    chains::IndexSettings,
    parser::connection_parser::{build_connection_conf, is_protocol_supported},
    trace::TracingConfig,
    ChainConf, CoreContractAddresses, Settings, SignerConf,
};

pub use super::envs::*;

pub use self::json_value_parser::ValueParser;

mod connection_parser;
mod json_value_parser;

const DEFAULT_CHUNK_SIZE: u32 = 1999;

/// Try to extract the protocol from a chain config without fully parsing it.
/// Returns None if the protocol field is missing or invalid.
fn try_get_protocol(chain: &ValueParser) -> Option<HyperlaneDomainProtocol> {
    let mut err = ConfigParsingError::default();
    chain
        .chain(&mut err)
        .get_key("protocol")
        .parse_from_str::<HyperlaneDomainProtocol>("Invalid Hyperlane domain protocol")
        .end()
}

/// The base agent config
#[derive(Debug, Deserialize)]
#[serde(transparent)]
pub struct RawAgentConf(Value);

fn agent_name_to_default_rpc_consensus_type(agent_name: &str) -> String {
    match agent_name {
        "validator" => "quorum".to_string(),
        "relayer" => "fallback".to_string(),
        "scraper" => "fallback".to_string(),
        _ => "fallback".to_string(),
    }
}

impl FromRawConf<RawAgentConf, Option<&HashSet<&str>>> for Settings {
    fn from_config_filtered(
        raw: RawAgentConf,
        cwp: &ConfigPath,
        filter: Option<&HashSet<&str>>,
        agent_name: &str,
    ) -> Result<Self, ConfigParsingError> {
        let mut err = ConfigParsingError::default();

        let p = ValueParser::new(cwp.clone(), &raw.0);

        let metrics_port = p
            .chain(&mut err)
            .get_opt_key("metricsPort")
            .parse_u16()
            .unwrap_or(9090);

        let fmt = p
            .chain(&mut err)
            .get_opt_key("log")
            .get_opt_key("format")
            .parse_value("Invalid log format")
            .unwrap_or_default();

        let level = p
            .chain(&mut err)
            .get_opt_key("log")
            .get_opt_key("level")
            .parse_value("Invalid log level")
            .unwrap_or_default();

        let raw_chains: Vec<(String, ValueParser)> = if let Some(filter) = filter {
            p.chain(&mut err)
                .get_opt_key("chains")
                .into_obj_iter()
                .map(|v| v.filter(|(k, _)| filter.contains(&**k)).collect())
        } else {
            p.chain(&mut err)
                .get_opt_key("chains")
                .into_obj_iter()
                .map(|v| v.collect())
        }
        .unwrap_or_default();

        let default_signer = p
            .chain(&mut err)
            .get_opt_key("defaultSigner")
            .and_then(parse_signer)
            .end();

        let default_rpc_consensus_type = agent_name_to_default_rpc_consensus_type(agent_name);

        let chains: HashMap<HyperlaneDomain, ChainConf> = raw_chains
            .into_iter()
            .filter_map(|(name, chain)| {
                // Pre-check if the protocol is supported before attempting to parse
                if let Some(protocol) = try_get_protocol(&chain) {
                    if !is_protocol_supported(protocol) {
                        tracing::warn!(
                            chain = %name,
                            protocol = %protocol,
                            "Skipping chain with unsupported protocol (enable with --features {protocol})"
                        );
                        return None;
                    }
                }
                parse_chain(chain, &name, default_rpc_consensus_type.as_str())
                    .take_config_err(&mut err)
                    .map(|v| (name, v))
            })
            .map(|(_, mut chain)| {
                if let Some(default_signer) = &default_signer {
                    chain.signer.get_or_insert_with(|| default_signer.clone());
                }
                (chain.domain.clone(), chain)
            })
            .collect();

        let domains = chains.keys().map(|k| (k.to_string(), k.clone())).collect();

        let known_addresses = p
            .chain(&mut err)
            .get_opt_key("knownAddresses")
            .parse_from_str("Expected known address list path")
            .end();

        err.into_result(Self {
            domains,
            chains,
            metrics_port,
            tracing: TracingConfig { fmt, level },
            known_addresses,
        })
    }
}

/// The chain name and ChainMetadata
fn parse_chain(
    chain: ValueParser,
    name: &str,
    default_rpc_consensus_type: &str,
) -> ConfigResult<ChainConf> {
    let mut err = ConfigParsingError::default();

    let domain = parse_domain(chain.clone(), name).take_config_err(&mut err);
    let signer = chain
        .chain(&mut err)
        .get_opt_key("signer")
        .and_then(parse_signer)
        .end();

    let identity = chain
        .chain(&mut err)
        .get_opt_key("identity")
        .and_then(parse_signer)
        .end();

    // Fail fast: 'identity' is Sealevel-only.  Catching this here avoids
    // silent acceptance on EVM/Cosmos chains that would only fail hours later
    // when build_mailbox is first called.  If the protocol is unrecognised we
    // skip the check and let other validations surface the protocol error.
    if identity.is_some() {
        if let Some(protocol) = try_get_protocol(&chain) {
            if protocol != HyperlaneDomainProtocol::Sealevel {
                err.push(
                    chain.cwp.clone(),
                    eyre!(
                        "'identity' is only supported for Sealevel chains, \
                         but chain '{}' uses protocol '{:?}'",
                        name,
                        protocol
                    ),
                );
            }
        }
    }

    // measured in seconds (with fractions)
    let estimated_block_time = chain
        .chain(&mut err)
        .get_opt_key("blocks")
        .get_key("estimateBlockTime")
        .parse_value("Invalid estimateBlockTime")
        .map(Duration::from_secs_f64)
        .unwrap_or(Duration::from_secs(1));

    let reorg_period = chain
        .chain(&mut err)
        .get_opt_key("blocks")
        .get_key("reorgPeriod")
        .parse_value("Invalid reorgPeriod")
        .unwrap_or(ReorgPeriod::from_blocks(1));

    let rpcs =
        parse_base_and_override_urls(&chain, "rpcUrls", "customRpcUrls", "http", &mut err, false);

    let from = chain
        .chain(&mut err)
        .get_opt_key("index")
        .get_opt_key("from")
        .parse_i64()
        .unwrap_or(0);
    let chunk_size = chain
        .chain(&mut err)
        .get_opt_key("index")
        .get_opt_key("chunk")
        .parse_u32()
        .unwrap_or(DEFAULT_CHUNK_SIZE);
    let configured_mode: Option<IndexMode> = chain
        .chain(&mut err)
        .get_opt_key("index")
        .get_opt_key("mode")
        .parse_value("Invalid index mode")
        .end();
    let mode = configured_mode.unwrap_or_else(|| {
        domain
            .as_ref()
            .and_then(|d| match d.domain_protocol() {
                HyperlaneDomainProtocol::Ethereum => Some(IndexMode::Block),
                HyperlaneDomainProtocol::Sealevel => Some(IndexMode::Sequence),
                HyperlaneDomainProtocol::Midnight => Some(IndexMode::Block),
                _ => None,
            })
            .unwrap_or_default()
    });
    // Defaults to 5s; overridable via `index.interval` (seconds).
    let interval_secs = chain
        .chain(&mut err)
        .get_opt_key("index")
        .get_opt_key("interval")
        .parse_u64()
        .end();
    if interval_secs == Some(0) {
        err.push(
            chain.cwp.clone(),
            eyre!("`index.interval` must be greater than zero, or omitted for the 5s default"),
        );
    }
    let idle_sleep_duration = interval_secs
        .map(Duration::from_secs)
        .unwrap_or(Duration::from_secs(5));

    let mailbox = chain
        .chain(&mut err)
        .get_key("mailbox")
        .parse_address_hash()
        .end();
    let interchain_gas_paymaster = chain
        .chain(&mut err)
        .get_key("interchainGasPaymaster")
        .parse_address_hash()
        .end();
    let validator_announce = chain
        .chain(&mut err)
        .get_key("validatorAnnounce")
        .parse_address_hash()
        .end();
    let merkle_tree_hook = chain
        .chain(&mut err)
        .get_key("merkleTreeHook")
        .parse_address_hash()
        .end();

    let batch_contract_address = chain
        .chain(&mut err)
        .get_opt_key("batchContractAddress")
        .parse_address_hash()
        .end();

    let max_batch_size = chain
        .chain(&mut err)
        .get_opt_key("maxBatchSize")
        .parse_u32()
        .unwrap_or(1);

    let bypass_batch_simulation = chain
        .chain(&mut err)
        .get_opt_key("bypassBatchSimulation")
        .parse_bool()
        .unwrap_or(false);

    let max_submit_queue_length = chain
        .chain(&mut err)
        .get_opt_key("maxSubmitQueueLength")
        .parse_u32()
        .end();

    let ignore_reorg_reports = chain
        .chain(&mut err)
        .get_opt_key("ignoreReorgReports")
        .parse_bool()
        .unwrap_or(false);

    let confirmations = chain
        .chain(&mut err)
        .get_opt_key("blocks")
        .get_opt_key("confirmations")
        .parse_u32()
        .unwrap_or(1);

    // chainId can be a number (EVM) or a string (Cosmos), so we need to handle both.
    let chain_id = chain
        .chain(&mut err)
        .get_opt_key("chainId")
        .parse_value::<serde_json::Value>("Invalid chainId")
        .map(|v| match v {
            serde_json::Value::String(s) => s,
            serde_json::Value::Number(n) => n.to_string(),
            other => other.to_string(),
        })
        .unwrap_or_default();

    let configured_decimals = chain
        .chain(&mut err)
        .get_opt_key("nativeToken")
        .get_opt_key("decimals")
        .parse_u32()
        .end();
    let native_token_decimals = configured_decimals.unwrap_or(18);

    let native_token_symbol = chain
        .chain(&mut err)
        .get_opt_key("nativeToken")
        .get_opt_key("symbol")
        .parse_string()
        .unwrap_or("")
        .to_owned();

    let native_token_denom = chain
        .chain(&mut err)
        .get_opt_key("nativeToken")
        .get_opt_key("denom")
        .parse_string()
        .unwrap_or("")
        .to_owned();

    cfg_unwrap_all!(&chain.cwp, err: [domain]);
    let connection = build_connection_conf(
        domain.domain_protocol(),
        &rpcs,
        &chain,
        &mut err,
        default_rpc_consensus_type,
        OpSubmissionConfig {
            batch_contract_address,
            max_batch_size,
            bypass_batch_simulation,
            max_submit_queue_length,
        },
    );

    cfg_unwrap_all!(&chain.cwp, err: [connection, mailbox, interchain_gas_paymaster, validator_announce, merkle_tree_hook]);

    let configured_submitter = chain
        .chain(&mut err)
        .get_opt_key("submitter")
        .parse_from_str::<SubmitterType>("Invalid Submitter type")
        .end();
    if domain.domain_protocol() == HyperlaneDomainProtocol::Midnight {
        check_midnight_chain(
            &chain.cwp,
            &mut err,
            MidnightChainSettings {
                decimals: configured_decimals,
                mode: configured_mode,
                submitter: configured_submitter,
                mailbox,
                merkle_tree_hook,
            },
        );
    }
    // for EVM chains, default to `SubmitterType::Lander` if not specified
    let submitter = match configured_submitter {
        Some(submitter_type) => submitter_type,
        None => match connection.protocol() {
            HyperlaneDomainProtocol::Ethereum
            | HyperlaneDomainProtocol::Aleo
            | HyperlaneDomainProtocol::Radix
            | HyperlaneDomainProtocol::Sealevel
            | HyperlaneDomainProtocol::Tron => SubmitterType::Lander,
            _ => Default::default(),
        },
    };
    err.into_result(ChainConf {
        domain,
        signer,
        identity,
        submitter,
        estimated_block_time,
        reorg_period,
        addresses: CoreContractAddresses {
            mailbox,
            interchain_gas_paymaster,
            validator_announce,
            merkle_tree_hook,
        },
        connection,
        metrics_conf: Default::default(),
        index: IndexSettings {
            from,
            chunk_size,
            mode,
            idle_sleep_duration,
            configured_interval: interval_secs.map(Duration::from_secs),
        },
        confirmations,
        chain_id,
        ignore_reorg_reports,
        native_token: NativeToken {
            decimals: native_token_decimals,
            symbol: native_token_symbol,
            denom: native_token_denom,
        },
    })
}

/// What a Midnight chain config must say, or must not.
struct MidnightChainSettings {
    decimals: Option<u32>,
    mode: Option<IndexMode>,
    submitter: Option<SubmitterType>,
    mailbox: H256,
    merkle_tree_hook: H256,
}

/// Config mistakes on a Midnight chain that would otherwise load clean and
/// fail later, or misreport, with no error naming the field.
fn check_midnight_chain(cwp: &ConfigPath, err: &mut ConfigParsingError, s: MidnightChainSettings) {
    let night_decimals = u32::from(decimals_by_protocol(HyperlaneDomainProtocol::Midnight));
    match s.decimals {
        Some(decimals) if decimals == night_decimals => {}
        Some(decimals) => err.push(
            cwp.join("native_token").join("decimals"),
            eyre!("`nativeToken.decimals` is {decimals}, but NIGHT has {night_decimals}"),
        ),
        None => err.push(
            cwp.join("native_token").join("decimals"),
            eyre!(
                "`nativeToken.decimals` is required on a Midnight chain and must be \
                 {night_decimals}; without it balances are read as 18 decimals"
            ),
        ),
    }
    if matches!(s.mode, Some(IndexMode::Sequence)) {
        err.push(
            cwp.join("index").join("mode"),
            eyre!(
                "`index.mode: sequence` does not work on Midnight: the indexer numbers \
                 events across every contract. Leave it unset"
            ),
        );
    }
    if s.submitter == Some(SubmitterType::Lander) {
        err.push(
            cwp.join("submitter"),
            eyre!("`submitter: lander` is not implemented for Midnight. Leave it unset"),
        );
    }
    if s.mailbox != s.merkle_tree_hook {
        err.push(
            cwp.join("merkle_tree_hook"),
            eyre!(
                "`merkleTreeHook` must be the same contract as `mailbox` on Midnight: \
                 night is both"
            ),
        );
    }
}

/// Expects ChainMetadata
fn parse_domain(chain: ValueParser, name: &str) -> ConfigResult<HyperlaneDomain> {
    let mut err = ConfigParsingError::default();
    let internal_name = chain.chain(&mut err).get_key("name").parse_string().end();

    if let Some(internal_name) = internal_name {
        if internal_name != name {
            Err(eyre!(
                "detected chain name mismatch, the config may be corrupted"
            ))
        } else {
            Ok(())
        }
    } else {
        Err(eyre!("missing chain name, the config may be corrupted"))
    }
    .take_err(&mut err, || (&chain.cwp).add("name"));

    let domain_id = chain
        .chain(&mut err)
        .get_opt_key("domainId")
        .parse_u32()
        .end()
        .or_else(|| chain.chain(&mut err).get_key("chainId").parse_u32().end());

    let protocol = chain
        .chain(&mut err)
        .get_key("protocol")
        .parse_from_str::<HyperlaneDomainProtocol>("Invalid Hyperlane domain protocol")
        .end();

    let technical_stack = chain
        .chain(&mut err)
        .get_opt_key("technicalStack")
        .parse_from_str::<HyperlaneDomainTechnicalStack>("Invalid chain technical stack")
        .end()
        .or_else(|| Some(HyperlaneDomainTechnicalStack::default()));

    cfg_unwrap_all!(&chain.cwp, err: [domain_id, protocol, technical_stack]);

    let domain = HyperlaneDomain::from_config(domain_id, name, protocol, technical_stack)
        .context("Invalid domain data")
        .take_err(&mut err, || chain.cwp.clone());

    cfg_unwrap_all!(&chain.cwp, err: [domain]);
    err.into_result(domain)
}

/// Expects AgentSigner.
fn parse_signer(signer: ValueParser) -> ConfigResult<SignerConf> {
    let mut err = ConfigParsingError::default();

    let signer_type = signer
        .chain(&mut err)
        .get_opt_key("type")
        .parse_string()
        .end();

    let key_is_some = matches!(signer.get_opt_key("key"), Ok(Some(_)));
    let id_is_some = matches!(signer.get_opt_key("id"), Ok(Some(_)));
    let region_is_some = matches!(signer.get_opt_key("region"), Ok(Some(_)));

    macro_rules! parse_signer {
        (hexKey) => {{
            let key = signer
                .chain(&mut err)
                .get_key("key")
                .parse_private_key()
                .unwrap_or_default();
            err.into_result(SignerConf::HexKey { key })
        }};
        (aws) => {{
            let id = signer
                .chain(&mut err)
                .get_key("id")
                .parse_string()
                .unwrap_or("")
                .to_owned();
            let region = signer
                .chain(&mut err)
                .get_key("region")
                .parse_string()
                .unwrap_or_default()
                .to_owned();
            err.into_result(SignerConf::Aws { id, region })
        }};
        (gcp) => {{
            let key_version_name = signer
                .chain(&mut err)
                .get_key("keyVersionName")
                .parse_string()
                .unwrap_or("")
                .to_owned();
            err.into_result(SignerConf::Gcp { key_version_name })
        }};
        (cosmosKey) => {{
            let key = signer
                .chain(&mut err)
                .get_key("key")
                .parse_private_key()
                .unwrap_or_default();
            let prefix = signer
                .chain(&mut err)
                .get_key("prefix")
                .parse_string()
                .unwrap_or_default();
            let account_address_type = signer
                .chain(&mut err)
                .get_opt_key("accountAddressType")
                .parse_from_str("Expected Account Address Type")
                .end()
                .unwrap_or_default();
            err.into_result(SignerConf::CosmosKey {
                key,
                prefix: prefix.to_string(),
                account_address_type,
            })
        }};
        (starkKey) => {{
            let key = signer
                .chain(&mut err)
                .get_opt_key("key")
                .parse_private_key()
                .unwrap_or_default();
            let address = signer
                .chain(&mut err)
                .get_opt_key("address")
                .parse_address_hash()
                .unwrap_or_default();
            let is_legacy = signer
                .chain(&mut err)
                .get_opt_key("legacy")
                .parse_bool()
                .unwrap_or(false);
            err.into_result(SignerConf::StarkKey {
                key,
                address,
                is_legacy,
            })
        }};
        (radixKey) => {{
            let key = signer
                .chain(&mut err)
                .get_opt_key("key")
                .parse_private_key()
                .unwrap_or_default();
            let suffix = signer
                .chain(&mut err)
                .get_opt_key("suffix")
                .parse_string()
                .unwrap_or_default();
            err.into_result(SignerConf::RadixKey {
                key,
                suffix: suffix.to_owned(),
            })
        }};
    }

    match signer_type {
        Some("hexKey") => parse_signer!(hexKey),
        Some("aws") => parse_signer!(aws),
        Some("gcp") => parse_signer!(gcp),
        Some("cosmosKey") => parse_signer!(cosmosKey),
        Some("starkKey") => parse_signer!(starkKey),
        Some("radixKey") => parse_signer!(radixKey),
        // The TS SDK emits an explicit `{"type": "node"}`, so accept that
        // alongside the bare `{}` form.
        Some("node") => Ok(SignerConf::Node),
        Some(t) => {
            Err(eyre!("Unknown signer type `{t}`")).into_config_result(|| (&signer.cwp).add("type"))
        }
        None if key_is_some => parse_signer!(hexKey),
        None if id_is_some | region_is_some => parse_signer!(aws),
        None => Ok(SignerConf::Node),
    }
}

/// Parser for agent signers.
#[derive(Debug, Deserialize)]
#[serde(transparent)]
pub struct RawAgentSignerConf(Value);

impl FromRawConf<RawAgentSignerConf> for SignerConf {
    fn from_config_filtered(
        raw: RawAgentSignerConf,
        cwp: &ConfigPath,
        _filter: (),
        _agent_name: &str,
    ) -> ConfigResult<Self> {
        parse_signer(ValueParser::new(cwp.clone(), &raw.0))
    }
}

/// Recursively re-cases a json value's keys to the given case.
pub fn recase_json_value(mut val: Value, case: Case) -> Value {
    match &mut val {
        Value::Array(ary) => {
            for i in ary {
                let val = recase_json_value(i.take(), case);
                *i = val;
            }
        }
        Value::Object(obj) => {
            let keys = obj.keys().cloned().collect_vec();
            for key in keys {
                let val = match obj.remove(&key) {
                    Some(v) => v,
                    None => continue,
                };

                let cased_key = key.to_case(case);
                obj.insert(cased_key, recase_json_value(val, case));
            }
        }
        _ => {}
    }
    val
}

/// Parse a JSON array from a ValueParser, handling both stringified JSON and native arrays.
pub fn parse_json_array(p: ValueParser) -> Option<(ConfigPath, Value)> {
    let mut err = ConfigParsingError::default();

    match p {
        ValueParser {
            val: Value::String(array_str),
            cwp,
        } => serde_json::from_str::<Value>(array_str)
            .context("Expected JSON string")
            .take_err(&mut err, || cwp.clone())
            .map(|v| (cwp, recase_json_value(v, Case::Flat))),
        ValueParser {
            val: value @ Value::Array(_),
            cwp,
        } => Some((cwp, value.clone())),
        _ => Err(eyre!("Expected JSON array or stringified JSON"))
            .take_err(&mut err, || p.cwp.clone()),
    }
}

/// Parse a matching list from a ValueParser.
pub fn parse_matching_list(p: ValueParser) -> ConfigResult<MatchingList> {
    let mut err = ConfigParsingError::default();

    let raw_list = parse_json_array(p.clone()).map(|(_, v)| v);
    let Some(raw_list) = raw_list else {
        return err.into_result(MatchingList::default());
    };
    let p = ValueParser::new(p.cwp.clone(), &raw_list);
    let ml = p
        .parse_value::<MatchingList>("Expected matching list")
        .take_config_err(&mut err)
        .unwrap_or_default();

    err.into_result(ml)
}

/// Expects AgentSigner.
fn parse_cosmos_gas_price(gas_price: ValueParser) -> ConfigResult<RawCosmosAmount> {
    let mut err = ConfigParsingError::default();

    let amount = gas_price
        .chain(&mut err)
        .get_opt_key("amount")
        .parse_string()
        .end();

    let denom = gas_price
        .chain(&mut err)
        .get_opt_key("denom")
        .parse_string()
        .end();
    cfg_unwrap_all!(&gas_price.cwp, err: [denom, amount]);
    err.into_result(RawCosmosAmount::new(denom.to_owned(), amount.to_owned()))
}

fn parse_urls(
    chain: &ValueParser,
    key: &str,
    protocol: &str,
    err: &mut ConfigParsingError,
    optional: bool,
) -> Vec<Url> {
    let chain = if optional {
        chain.chain(err).get_opt_key(key)
    } else {
        chain.chain(err).get_key(key)
    };
    chain
        .into_array_iter()
        .map(|urls| {
            urls.filter_map(|v| {
                v.chain(err)
                    .get_key(protocol)
                    .parse_from_str("Invalid url")
                    .end()
            })
            .collect_vec()
        })
        .unwrap_or_default()
}

fn parse_custom_urls(
    chain: &ValueParser,
    key: &str,
    err: &mut ConfigParsingError,
) -> Option<Vec<Url>> {
    chain
        .chain(err)
        .get_opt_key(key)
        .parse_string()
        .end()
        .map(|urls| {
            urls.split(',')
                .filter_map(|url| url.parse().take_err(err, || (&chain.cwp).add(key)))
                .collect_vec()
        })
}

fn parse_base_and_override_urls(
    chain: &ValueParser,
    base_key: &str,
    override_key: &str,
    protocol: &str,
    err: &mut ConfigParsingError,
    optional: bool,
) -> Vec<Url> {
    let base = parse_urls(chain, base_key, protocol, err, optional);
    let overrides = parse_custom_urls(chain, override_key, err);
    let combined = overrides.unwrap_or(base);

    if combined.is_empty() && !optional {
        let config_path = (&chain.cwp).add(base_key.to_ascii_lowercase());
        err.push(
            config_path,
            eyre!("Missing base {} definitions for chain", base_key),
        );
        let config_path = (&chain.cwp).add(override_key.to_lowercase());
        err.push(
            config_path,
            eyre!("Also missing {} overrides for chain", base_key),
        );
    }
    combined
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn supports_sequence_h256s() {
        let json_str = r#"[{"origindomain":1399811151,"senderaddress":["0x6AD4DEBA8A147d000C09de6465267a9047d1c217","0x6AD4DEBA8A147d000C09de6465267a9047d1c218"],"destinationdomain":11155111,"recipientaddress":["0x6AD4DEBA8A147d000C09de6465267a9047d1c217","0x6AD4DEBA8A147d000C09de6465267a9047d1c218"]}]"#;

        // Test parsing directly into MatchingList
        serde_json::from_str::<MatchingList>(json_str).unwrap();

        // Test parsing into a Value and then into MatchingList, which is the path used
        // by the agent config parser.
        let val: serde_json::Value = serde_json::from_str(json_str).unwrap();
        let value_parser = ValueParser::new(Default::default(), &val);
        parse_matching_list(value_parser).unwrap();
    }
}

#[cfg(all(test, feature = "midnight"))]
mod midnight_tests {
    use serde_json::json;

    use super::*;
    use crate::settings::ChainConnectionConf;

    const NIGHT: &str = "0x0000000000000000000000000000000000000000000000000000000000000001";

    fn chain() -> Value {
        json!({
            "name": "midnight",
            "domainId": 1234,
            "protocol": "midnight",
            "rpcUrls": [{ "http": "http://127.0.0.1:9944" }],
            "gatewayUrls": [{ "http": "http://127.0.0.1:8088/api/v3/graphql" }],
            "toolkitPath": std::env::current_exe().unwrap().to_str().unwrap(),
            "mailbox": NIGHT,
            "merkleTreeHook": NIGHT,
            "interchainGasPaymaster": "0x0000000000000000000000000000000000000000000000000000000000000002",
            "validatorAnnounce": "0x0000000000000000000000000000000000000000000000000000000000000003",
            "nativeToken": { "name": "NIGHT", "symbol": "NIGHT", "decimals": 6 },
        })
    }

    /// The config loader hands the parser flat-case keys.
    fn flat(val: &Value) -> Value {
        match val {
            Value::Object(obj) => Value::Object(
                obj.iter()
                    .map(|(k, v)| (k.to_case(Case::Flat), flat(v)))
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(flat).collect()),
            other => other.clone(),
        }
    }

    fn parse(val: &Value) -> ConfigResult<ChainConf> {
        let cwp = ConfigPath::default().join("chains").join("midnight");
        parse_chain(ValueParser::new(cwp, &flat(val)), "midnight", "fallback")
    }

    fn parse_err(val: &Value) -> String {
        format!("{}", parse(val).unwrap_err())
    }

    #[test]
    fn accepts_a_complete_config_and_reads_the_indexer_from_gateway_urls() {
        let conf = parse(&chain()).unwrap();
        let ChainConnectionConf::Midnight(connection) = conf.connection else {
            panic!("not a Midnight connection");
        };
        assert_eq!(
            connection.indexer_graphql_url.as_str(),
            "http://127.0.0.1:8088/api/v3/graphql"
        );
        assert_eq!(conf.native_token.decimals, 6);
    }

    #[test]
    fn takes_only_the_undeployed_network_id_as_a_local_devnet() {
        let connection = |val: &Value| {
            let ChainConnectionConf::Midnight(connection) = parse(val).unwrap().connection else {
                panic!("not a Midnight connection");
            };
            connection
        };
        let mut val = chain();
        assert_eq!(connection(&val).network_id, None);
        assert!(!connection(&val).is_local_devnet());

        val["midnightNetworkId"] = json!("preview");
        assert_eq!(connection(&val).network_id.as_deref(), Some("preview"));
        assert!(!connection(&val).is_local_devnet());

        val["midnightNetworkId"] = json!("undeployed");
        assert!(connection(&val).is_local_devnet());
    }

    #[test]
    fn refuses_missing_or_wrong_decimals() {
        let mut val = chain();
        val["nativeToken"]
            .as_object_mut()
            .unwrap()
            .remove("decimals");
        assert!(parse_err(&val).contains("chains.midnight.nativeToken.decimals"));

        val["nativeToken"]["decimals"] = json!(18);
        let err = parse_err(&val);
        assert!(err.contains("nativeToken.decimals"), "{err}");
        assert!(err.contains("is 18, but NIGHT has 6"), "{err}");
    }

    #[test]
    fn refuses_sequence_index_mode() {
        let mut val = chain();
        val["index"] = json!({ "mode": "sequence" });
        assert!(parse_err(&val).contains("chains.midnight.index.mode"));

        val["index"] = json!({ "mode": "block" });
        parse(&val).unwrap();
    }

    #[test]
    fn refuses_the_lander_submitter() {
        let mut val = chain();
        val["submitter"] = json!("lander");
        assert!(parse_err(&val).contains("chains.midnight.submitter"));
    }

    #[test]
    fn refuses_a_merkle_tree_hook_other_than_the_mailbox() {
        let mut val = chain();
        val["merkleTreeHook"] =
            json!("0x0000000000000000000000000000000000000000000000000000000000000004");
        assert!(parse_err(&val).contains("chains.midnight.merkleTreeHook"));
    }

    #[test]
    fn refuses_a_missing_or_wrong_toolkit_path() {
        let mut val = chain();
        val.as_object_mut().unwrap().remove("toolkitPath");
        assert!(parse_err(&val).contains("chains.midnight.toolkitPath"));

        val["toolkitPath"] = json!("/nonexistent/submit-handle");
        let err = parse_err(&val);
        assert!(err.contains("chains.midnight.toolkitPath"), "{err}");
        assert!(err.contains("is not a file"), "{err}");
    }

    #[test]
    fn refuses_a_config_without_gateway_urls() {
        let mut val = chain();
        val.as_object_mut().unwrap().remove("gatewayUrls");
        val["indexerGraphqlUrl"] = json!("http://127.0.0.1:8088/api/v3/graphql");
        assert!(parse_err(&val).contains("chains.midnight.gatewayUrls"));
    }

    // The first `rpcUrls` entry is the node the indexer is checked against.
    #[test]
    fn refuses_a_config_without_a_node_in_rpc_urls() {
        let mut val = chain();
        val.as_object_mut().unwrap().remove("rpcUrls");
        assert!(parse_err(&val).contains("chains.midnight.rpcUrls"));

        let mut val = chain();
        val["rpcUrls"] = json!([]);
        let err = parse_err(&val);
        assert!(err.contains("Missing base rpcUrls definitions"), "{err}");
    }

    #[test]
    fn other_protocols_keep_the_decimals_default() {
        let val = json!({
            "name": "test1",
            "domainId": 9913371,
            "protocol": "ethereum",
            "rpcUrls": [{ "http": "http://127.0.0.1:8545" }],
            "mailbox": NIGHT,
            "merkleTreeHook": "0x0000000000000000000000000000000000000000000000000000000000000004",
            "interchainGasPaymaster": NIGHT,
            "validatorAnnounce": NIGHT,
            "index": { "mode": "sequence" },
        });
        let cwp = ConfigPath::default().join("chains").join("test1");
        let conf = parse_chain(ValueParser::new(cwp, &flat(&val)), "test1", "fallback").unwrap();
        assert_eq!(conf.native_token.decimals, 18);
    }

    #[test]
    fn submit_timeout_takes_whole_seconds_above_zero() {
        use super::connection_parser::midnight_submit_timeout;
        assert_eq!(
            midnight_submit_timeout(None).unwrap(),
            hyperlane_midnight::DEFAULT_SUBMIT_TIMEOUT
        );
        assert_eq!(
            midnight_submit_timeout(Some("60")).unwrap(),
            std::time::Duration::from_secs(60)
        );
        for raw in ["", "0", "abc", "-5", "1.5"] {
            let err = midnight_submit_timeout(Some(raw)).unwrap_err();
            assert!(err.to_string().contains("MIDNIGHT_SUBMIT_TIMEOUT_SECS"));
        }
    }
}
