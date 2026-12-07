//! Compares the chain addresses an agent will use with a known-good list.

use std::{collections::HashMap, fs, path::Path, str::FromStr};

use eyre::{bail, eyre, Context, Result};
use serde::Deserialize;
use tracing::warn;

use hyperlane_core::{HyperlaneDomainProtocol, H160, H256};

#[cfg(feature = "midnight")]
use super::chains::ChainConnectionConf;
use super::{base::Settings, chains::CoreContractAddresses};

const FAILED: &str = "registry address check failed";

/// The known list: one route between a Midnight chain and a remote chain, with
/// every deployment of it that is still trusted. Only the fields the agents
/// compare are read.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownAddresses {
    pub midnight: KnownMidnightChain,
    pub remote: KnownRemoteChain,
    pub deployments: Vec<KnownDeployment>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownMidnightChain {
    pub chain_name: String,
    pub domain: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownRemoteChain {
    pub chain_name: String,
    pub domain: u32,
}

/// A null address is one the list does not know yet and is skipped.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownDeployment {
    pub name: String,
    pub midnight: KnownMidnightAddresses,
    pub remote: HashMap<String, Option<String>>,
    /// The block night was deployed in.
    #[serde(default)]
    pub midnight_deploy_block: Option<u64>,
    /// The block the route's token on the remote chain was deployed in.
    #[serde(default)]
    pub remote_deploy_block: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownMidnightAddresses {
    pub night: Option<String>,
    pub igp: Option<String>,
    pub validator_announce: Option<String>,
}

/// The two chains of a known list and the deployment the agent's chain
/// config matched.
#[derive(Debug, Clone)]
pub struct KnownRoute {
    pub midnight: KnownMidnightChain,
    pub remote: KnownRemoteChain,
    pub deployment: KnownDeployment,
}

impl KnownDeployment {
    /// An address the deployment records, by its key in the list
    /// (`midnight.night`, `remote.tokenRouter`, ...); `None` when it records
    /// none.
    pub fn address(&self, key: &str) -> Result<Option<H256>> {
        known_value(self, key)
            .map(|value| {
                known_to_h256(value).with_context(|| {
                    format!("known list entry {:?} has an invalid {key}", self.name)
                })
            })
            .transpose()
    }
}

/// One address from the agent's chain config, keyed the way the known list
/// names it (`midnight.night`, `remote.mailbox`, ...).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedAddress {
    pub key: &'static str,
    pub value: H256,
}

impl Settings {
    /// Checks the chain config against the list named by `knownAddresses`.
    /// A Midnight chain that is not a local devnet must be on the list, so
    /// without one the agent does not start. On a local devnet, unset means
    /// no check and a warning.
    pub fn check_known_addresses(&self) -> Result<()> {
        self.known_route().map(drop)
    }

    /// The same check as `check_known_addresses`, returning the deployment
    /// the chain config matched; `None` when no list is set.
    pub fn known_route(&self) -> Result<Option<KnownRoute>> {
        let must_be_listed = self.midnight_chains_off_the_devnet();
        let Some(path) = &self.known_addresses else {
            if let Some(chain) = must_be_listed.first() {
                bail!(
                    "{FAILED}: knownAddresses is not set, so the addresses of {chain} cannot be \
                     checked. Point it at the deployment's known address list; only a local \
                     devnet (midnightNetworkId `undeployed`) runs without one"
                );
            }
            // Agents with no Midnight chain log what upstream's do.
            if self
                .chains
                .keys()
                .any(|domain| domain.domain_protocol() == HyperlaneDomainProtocol::Midnight)
            {
                warn!(
                    "Chain addresses were not checked against a known list (knownAddresses is unset)"
                );
            }
            return Ok(None);
        };
        let known = read_known_addresses(path)?;
        if let Some(chain) = must_be_listed
            .iter()
            .find(|chain| **chain != known.midnight.chain_name)
        {
            bail!(
                "{FAILED}: the known list is for \"{}\", so the addresses of {chain} would not \
                 be checked",
                known.midnight.chain_name
            );
        }
        let loaded = self.loaded_addresses(&known)?;
        let deployment = compare_known_addresses(&loaded, &known)?;
        self.check_index_from(&known, deployment, !must_be_listed.is_empty())?;
        Ok(Some(KnownRoute {
            midnight: known.midnight.clone(),
            remote: known.remote.clone(),
            deployment: deployment.clone(),
        }))
    }

    /// The loaded Midnight chains that are not a local devnet, by name.
    fn midnight_chains_off_the_devnet(&self) -> Vec<&str> {
        #[cfg(feature = "midnight")]
        let mut chains: Vec<&str> = self
            .chains
            .values()
            .filter_map(|conf| match &conf.connection {
                ChainConnectionConf::Midnight(connection) if !connection.is_local_devnet() => {
                    Some(conf.domain.name())
                }
                _ => None,
            })
            .collect();
        #[cfg(not(feature = "midnight"))]
        let mut chains: Vec<&str> = Vec::new();
        chains.sort_unstable();
        chains
    }

    /// An agent that starts reading a chain after the block the route's
    /// contract there was deployed in never sees the transfers made before.
    /// Off a local devnet the deployment has to record the block of each
    /// chain the agent loads.
    fn check_index_from(
        &self,
        known: &KnownAddresses,
        deployment: &KnownDeployment,
        off_the_devnet: bool,
    ) -> Result<()> {
        let sides = [
            (
                "midnight",
                &known.midnight.chain_name,
                "midnightDeployBlock",
                deployment.midnight_deploy_block,
                "night was deployed in",
            ),
            (
                "remote",
                &known.remote.chain_name,
                "remoteDeployBlock",
                deployment.remote_deploy_block,
                "the route's token was deployed in",
            ),
        ];
        for (side, chain_name, field, deploy_block, deployed_in) in sides {
            let Some(domain) = self.domains.get(chain_name) else {
                continue;
            };
            let Some(deploy_block) = deploy_block else {
                if off_the_devnet {
                    bail!(
                        "{FAILED}: deployment \"{}\" has no {field}, so {side} index.from cannot \
                         be checked. Add the block {deployed_in}; only a local devnet \
                         (midnightNetworkId `undeployed`) runs without it",
                        deployment.name
                    );
                }
                continue;
            };
            let from = self.chain_setup(domain)?.index.from;
            if from > i64::try_from(deploy_block).unwrap_or(i64::MAX) {
                bail!(
                    "{FAILED}: {side} index.from is {from}, after block {deploy_block}, which \
                     {deployed_in} (deployment \"{}\"); transfers made before it would never be \
                     seen",
                    deployment.name
                );
            }
        }
        Ok(())
    }

    /// The addresses of the two chains the known list names, for the chains
    /// this agent loaded. A validator loads only its origin chain, so a chain
    /// missing from the config is skipped rather than failed.
    fn loaded_addresses(&self, known: &KnownAddresses) -> Result<Vec<LoadedAddress>> {
        let mut loaded = Vec::new();
        let sides = [
            (
                "midnight",
                &known.midnight.chain_name,
                known.midnight.domain,
            ),
            ("remote", &known.remote.chain_name, known.remote.domain),
        ];
        for (side, chain_name, known_domain) in sides {
            let Some(domain) = self.domains.get(chain_name) else {
                continue;
            };
            let conf = self.chain_setup(domain)?;
            if conf.domain.id() != known_domain {
                bail!(
                    "{FAILED}: {side}.domain is {}, the known list has {known_domain}",
                    conf.domain.id()
                );
            }
            push_loaded(&mut loaded, side, &conf.addresses);
        }
        if loaded.is_empty() {
            bail!(
                "{FAILED}: neither \"{}\" nor \"{}\" from the known list is in the agent's chain config",
                known.midnight.chain_name,
                known.remote.chain_name
            );
        }
        Ok(loaded)
    }
}

// The night contract is the Midnight mailbox and its merkle tree hook.
fn push_loaded(loaded: &mut Vec<LoadedAddress>, side: &str, addresses: &CoreContractAddresses) {
    let fields: &[(&'static str, H256)] = if side == "midnight" {
        &[
            ("midnight.night", addresses.mailbox),
            ("midnight.night", addresses.merkle_tree_hook),
            ("midnight.igp", addresses.interchain_gas_paymaster),
            ("midnight.validatorAnnounce", addresses.validator_announce),
        ]
    } else {
        &[
            ("remote.mailbox", addresses.mailbox),
            ("remote.merkleTreeHook", addresses.merkle_tree_hook),
            (
                "remote.interchainGasPaymaster",
                addresses.interchain_gas_paymaster,
            ),
        ]
    };
    loaded.extend(
        fields
            .iter()
            .map(|(key, value)| LoadedAddress { key, value: *value }),
    );
}

pub fn read_known_addresses(path: &Path) -> Result<KnownAddresses> {
    let text = fs::read_to_string(path)
        .with_context(|| format!("reading the known address list at {}", path.display()))?;
    serde_json::from_str(&text)
        .with_context(|| format!("parsing the known address list at {}", path.display()))
}

fn known_value<'a>(deployment: &'a KnownDeployment, key: &str) -> Option<&'a str> {
    let value = match key {
        "midnight.night" => &deployment.midnight.night,
        "midnight.igp" => &deployment.midnight.igp,
        "midnight.validatorAnnounce" => &deployment.midnight.validator_announce,
        _ => key
            .strip_prefix("remote.")
            .and_then(|field| deployment.remote.get(field))?,
    };
    value.as_deref()
}

/// Known values are hex with or without `0x`: 20 bytes for an EVM address,
/// 32 for a Midnight contract. Either is compared as the left-padded H256 the
/// config parser produces.
fn known_to_h256(value: &str) -> Result<H256> {
    let hex = value.strip_prefix("0x").unwrap_or(value);
    let prefixed = format!("0x{hex}");
    let parsed = match hex.len() {
        40 => H160::from_str(&prefixed).map(Into::into),
        64 => H256::from_str(&prefixed),
        n => bail!("{value} is {n} hex characters, expected 40 or 64"),
    };
    parsed.map_err(|_| eyre!("{value} is not hex"))
}

/// Prints the loaded address at the width the known list uses for it.
fn display_loaded(value: H256, known: &str) -> String {
    if known.strip_prefix("0x").unwrap_or(known).len() == 40 {
        format!("{:?}", H160::from_slice(&value.as_bytes()[12..]))
    } else {
        format!("{value:?}")
    }
}

/// A deployment entry matches when every address it knows that was also
/// loaded is equal, and the first one that does is returned. On failure the
/// error names the first changed address of the entry with the most equal
/// addresses.
pub fn compare_known_addresses<'a>(
    loaded: &[LoadedAddress],
    known: &'a KnownAddresses,
) -> Result<&'a KnownDeployment> {
    struct Candidate<'a> {
        deployment: &'a KnownDeployment,
        matched: usize,
        mismatch: (&'a LoadedAddress, &'a str),
    }
    let mut closest: Option<Candidate> = None;

    for deployment in &known.deployments {
        let mut matched: usize = 0;
        let mut mismatch = None;
        for entry in loaded {
            let Some(expected) = known_value(deployment, entry.key) else {
                continue;
            };
            let expected_h256 = known_to_h256(expected).with_context(|| {
                format!(
                    "known list entry {:?} has an invalid {}",
                    deployment.name, entry.key
                )
            })?;
            if expected_h256 == entry.value {
                matched = matched.saturating_add(1);
            } else if mismatch.is_none() {
                mismatch = Some((entry, expected));
            }
        }
        let Some(mismatch) = mismatch else {
            return Ok(deployment);
        };
        if closest.as_ref().is_none_or(|c| matched > c.matched) {
            closest = Some(Candidate {
                deployment,
                matched,
                mismatch,
            });
        }
    }

    let Candidate {
        deployment,
        mismatch: (entry, expected),
        ..
    } = closest.ok_or_else(|| eyre!("{FAILED}: the known list has no deployments"))?;
    bail!(
        "{FAILED}: {} is {}, the known list has {expected} (deployment \"{}\")",
        entry.key,
        display_loaded(entry.value, expected),
        deployment.name
    )
}

#[cfg(test)]
mod test {
    use std::io::Write;

    use hyperlane_core::config::{ConfigPath, FromRawConf};
    use serde_json::{json, Value};

    use super::*;
    use crate::settings::parser::RawAgentConf;

    const NIGHT: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const OLD_NIGHT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const IGP: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const VA: &str = "3333333333333333333333333333333333333333333333333333333333333333";

    fn known_list() -> Value {
        json!({
            "route": "NIGHT/midnight1-test4",
            "midnight": { "chainName": "midnight1", "network": "devnet", "domain": 12340 },
            "remote": { "chainName": "test4", "domain": 31337 },
            "deployments": [
                {
                    "name": "July 2026",
                    "deployed": "2026-07-24",
                    "midnight": { "night": OLD_NIGHT, "igp": IGP, "validatorAnnounce": VA },
                    "remote": {
                        "tokenRouter": "0x00000000000000000000000000000000000000a1",
                        "tokenIsm": "0x00000000000000000000000000000000000000e1",
                        "mailbox": "0x00000000000000000000000000000000000000b1",
                        "merkleTreeHook": "0x00000000000000000000000000000000000000c1",
                        "interchainGasPaymaster": "0x00000000000000000000000000000000000000d1"
                    }
                },
                {
                    "name": "August 2026",
                    "deployed": "2026-08-20",
                    "midnight": { "night": NIGHT, "igp": IGP, "validatorAnnounce": VA },
                    "remote": {
                        "tokenRouter": "0x00000000000000000000000000000000000000a2",
                        "tokenIsm": "0x00000000000000000000000000000000000000e2",
                        "mailbox": "0x00000000000000000000000000000000000000b2",
                        "merkleTreeHook": "0x00000000000000000000000000000000000000c2",
                        "interchainGasPaymaster": "0x00000000000000000000000000000000000000d2"
                    }
                }
            ]
        })
    }

    fn known() -> KnownAddresses {
        serde_json::from_value(known_list()).unwrap()
    }

    fn chain_config(
        name: &str,
        domain_id: u32,
        mailbox: &str,
        igp: &str,
        validator_announce: &str,
        merkle_tree_hook: &str,
    ) -> Value {
        json!({
            "name": name,
            "domainid": domain_id,
            "chainid": domain_id,
            "protocol": "ethereum",
            "rpcurls": [{ "http": "http://localhost:8545" }],
            "mailbox": mailbox,
            "interchaingaspaymaster": igp,
            "validatorannounce": validator_announce,
            "merkletreehook": merkle_tree_hook,
        })
    }

    // The agent's chain config as the August deployment: Midnight addresses
    // 32 bytes, EVM addresses checksummed.
    fn august_chains() -> Value {
        json!({
            "midnight1": chain_config(
                "midnight1", 12340,
                &format!("0x{NIGHT}"), &format!("0x{IGP}"), &format!("0x{VA}"), &format!("0x{NIGHT}"),
            ),
            "test4": chain_config(
                "test4", 31337,
                "0x00000000000000000000000000000000000000B2",
                "0x00000000000000000000000000000000000000D2",
                "0x00000000000000000000000000000000000000F2",
                "0x00000000000000000000000000000000000000C2",
            ),
        })
    }

    fn parse_settings(chains: Value, known_addresses: Option<&str>) -> Settings {
        let mut raw = json!({ "chains": chains });
        if let Some(path) = known_addresses {
            raw["knownaddresses"] = json!(path);
        }
        let raw: RawAgentConf = serde_json::from_value(raw).unwrap();
        Settings::from_config_filtered(raw, &ConfigPath::default(), None, "relayer").unwrap()
    }

    fn known_file(contents: &Value) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(contents.to_string().as_bytes()).unwrap();
        file
    }

    fn check(chains: Value, list: &Value) -> Result<()> {
        let file = known_file(list);
        parse_settings(chains, file.path().to_str()).check_known_addresses()
    }

    #[test]
    fn parses_the_setting_as_a_path() {
        let settings = parse_settings(august_chains(), Some("/etc/hyperlane/known.json"));
        assert_eq!(
            settings.known_addresses.as_deref(),
            Some(Path::new("/etc/hyperlane/known.json"))
        );
        assert_eq!(parse_settings(august_chains(), None).known_addresses, None);
    }

    #[test]
    #[tracing_test::traced_test]
    fn unset_setting_skips_the_check_and_warns_nothing_without_a_midnight_chain() {
        parse_settings(august_chains(), None)
            .check_known_addresses()
            .unwrap();
        assert!(!logs_contain("knownAddresses is unset"));
    }

    // The August chains with `midnight1` as a real Midnight chain on `network`.
    #[cfg(feature = "midnight")]
    fn august_chains_on(network: Option<&str>) -> Value {
        let mut chains = august_chains();
        chains["midnight1"]["protocol"] = json!("midnight");
        chains["midnight1"]["gatewayurls"] =
            json!([{ "http": "http://localhost:8088/api/v3/graphql" }]);
        chains["midnight1"]["toolkitpath"] = json!(std::env::current_exe().unwrap());
        chains["midnight1"]["nativetoken"] = json!({ "decimals": 6 });
        if let Some(network) = network {
            chains["midnight1"]["midnightnetworkid"] = json!(network);
        }
        chains
    }

    #[cfg(feature = "midnight")]
    #[test]
    #[tracing_test::traced_test]
    fn unset_setting_warns_on_a_local_devnet() {
        parse_settings(august_chains_on(Some("undeployed")), None)
            .check_known_addresses()
            .unwrap();
        assert!(logs_contain("knownAddresses is unset"));
    }

    #[cfg(feature = "midnight")]
    #[test]
    fn unset_setting_fails_off_the_local_devnet() {
        for network in [Some("preview"), None] {
            let error = parse_settings(august_chains_on(network), None)
                .check_known_addresses()
                .unwrap_err()
                .to_string();
            assert!(
                error.starts_with(
                    "registry address check failed: knownAddresses is not set, so the addresses of midnight1 cannot be checked"
                ),
                "{error}"
            );
        }
    }

    #[cfg(feature = "midnight")]
    #[test]
    fn fails_when_the_list_is_for_another_midnight_chain() {
        let mut list = known_list();
        list["midnight"]["chainName"] = json!("midnight2");
        let error = check(august_chains_on(Some("preview")), &list)
            .unwrap_err()
            .to_string();
        assert_eq!(
            error,
            "registry address check failed: the known list is for \"midnight2\", so the addresses of midnight1 would not be checked"
        );
        // On a local devnet the chain is not held to the list.
        check(august_chains_on(Some("undeployed")), &list).unwrap();
    }

    #[cfg(feature = "midnight")]
    #[test]
    fn passes_off_the_local_devnet_with_its_list() {
        check(
            august_chains_on(Some("preview")),
            &list_with_deploy_blocks(100, 100),
        )
        .unwrap();
    }

    fn list_with_deploy_blocks(midnight: u64, remote: u64) -> Value {
        let mut list = list_with_remote_deploy_block(remote);
        list["deployments"][1]["midnightDeployBlock"] = json!(midnight);
        list
    }

    // A relayer loads both chains, a Midnight validator only its own.
    #[cfg(feature = "midnight")]
    #[test]
    fn fails_off_the_local_devnet_without_the_deploy_block_of_a_loaded_chain() {
        let mut list = list_with_deploy_blocks(100, 100);
        list["deployments"][1]
            .as_object_mut()
            .unwrap()
            .remove("midnightDeployBlock");
        let mut validator_chains = august_chains_on(Some("preview"));
        validator_chains.as_object_mut().unwrap().remove("test4");
        for chains in [august_chains_on(Some("preview")), validator_chains.clone()] {
            let error = check(chains, &list).unwrap_err().to_string();
            assert_eq!(
                error,
                "registry address check failed: deployment \"August 2026\" has no midnightDeployBlock, so midnight index.from cannot be checked. Add the block night was deployed in; only a local devnet (midnightNetworkId `undeployed`) runs without it"
            );
        }

        let error = check(
            august_chains_on(Some("preview")),
            &list_with_midnight_deploy_block(100),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(
            error,
            "registry address check failed: deployment \"August 2026\" has no remoteDeployBlock, so remote index.from cannot be checked. Add the block the route's token was deployed in; only a local devnet (midnightNetworkId `undeployed`) runs without it"
        );
        // The validator does not load the remote chain, so its block is not needed.
        check(validator_chains, &list_with_midnight_deploy_block(100)).unwrap();
    }

    #[cfg(feature = "midnight")]
    #[test]
    fn passes_a_local_devnet_list_without_deploy_blocks() {
        check(august_chains_on(Some("undeployed")), &known_list()).unwrap();
    }

    fn list_with_midnight_deploy_block(block: u64) -> Value {
        let mut list = known_list();
        list["deployments"][1]["midnightDeployBlock"] = json!(block);
        list
    }

    fn chains_reading_midnight_from(from: u64) -> Value {
        let mut chains = august_chains();
        chains["midnight1"]["index"] = json!({ "from": from });
        chains
    }

    #[test]
    fn passes_a_midnight_start_at_or_before_the_night_deploy() {
        for from in [99, 100] {
            check(
                chains_reading_midnight_from(from),
                &list_with_midnight_deploy_block(100),
            )
            .unwrap();
        }
    }

    #[test]
    fn fails_a_midnight_start_after_the_night_deploy() {
        let error = check(
            chains_reading_midnight_from(101),
            &list_with_midnight_deploy_block(100),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(
            error,
            "registry address check failed: midnight index.from is 101, after block 100, which night was deployed in (deployment \"August 2026\"); transfers made before it would never be seen"
        );
    }

    #[test]
    fn returns_the_deployment_the_config_matched() {
        let file = known_file(&list_with_deploy_blocks(90, 100));
        let route = parse_settings(august_chains(), file.path().to_str())
            .known_route()
            .unwrap()
            .expect("a list is set");
        assert_eq!(route.midnight.chain_name, "midnight1");
        assert_eq!(route.remote.domain, 31337);
        assert_eq!(route.deployment.name, "August 2026");
        assert_eq!(route.deployment.midnight_deploy_block, Some(90));
        assert_eq!(
            route.deployment.address("remote.tokenRouter").unwrap(),
            Some(known_to_h256("0x00000000000000000000000000000000000000a2").unwrap())
        );
        assert_eq!(
            route.deployment.address("midnight.night").unwrap(),
            Some(known_to_h256(NIGHT).unwrap())
        );

        assert!(parse_settings(august_chains(), None)
            .known_route()
            .unwrap()
            .is_none());
    }

    #[test]
    fn passes_when_both_chains_match_one_deployment() {
        check(august_chains(), &known_list()).unwrap();
    }

    #[test]
    fn passes_for_a_validator_that_loaded_one_chain() {
        let mut chains = august_chains();
        chains.as_object_mut().unwrap().remove("test4");
        check(chains, &known_list()).unwrap();
    }

    #[test]
    fn fails_when_neither_chain_is_loaded() {
        let chains = json!({
            "other": chain_config(
                "other", 990099,
                "0x00000000000000000000000000000000000000B2",
                "0x00000000000000000000000000000000000000D2",
                "0x00000000000000000000000000000000000000F2",
                "0x00000000000000000000000000000000000000C2",
            ),
        });
        let error = check(chains, &known_list()).unwrap_err().to_string();
        assert_eq!(
            error,
            "registry address check failed: neither \"midnight1\" nor \"test4\" from the known list is in the agent's chain config"
        );
    }

    #[test]
    fn fails_on_a_domain_that_differs_from_the_known_list() {
        let mut chains = august_chains();
        chains["midnight1"]["domainid"] = json!(4321);
        let error = check(chains, &known_list()).unwrap_err().to_string();
        assert_eq!(
            error,
            "registry address check failed: midnight.domain is 4321, the known list has 12340"
        );
    }

    #[test]
    fn names_the_first_tampered_address_of_the_closest_entry() {
        let mut chains = august_chains();
        chains["test4"]["merkletreehook"] = json!(format!("0x{}", "ff".repeat(20)));
        let error = check(chains, &known_list()).unwrap_err().to_string();
        assert_eq!(
            error,
            format!(
                "registry address check failed: remote.merkleTreeHook is 0x{}, the known list has 0x00000000000000000000000000000000000000c2 (deployment \"August 2026\")",
                "ff".repeat(20)
            )
        );
    }

    #[test]
    fn catches_a_midnight_merkle_tree_hook_that_is_not_the_night_contract() {
        let mut chains = august_chains();
        chains["midnight1"]["merkletreehook"] = json!(format!("0x{OLD_NIGHT}"));
        let error = check(chains, &known_list()).unwrap_err().to_string();
        assert_eq!(
            error,
            format!(
                "registry address check failed: midnight.night is 0x{OLD_NIGHT}, the known list has {NIGHT} (deployment \"August 2026\")"
            )
        );
    }

    #[test]
    fn reports_against_the_entry_with_the_most_matching_fields() {
        // July wins on the midnight fields, August on the three remote ones.
        let mut chains = august_chains();
        chains["midnight1"]["mailbox"] = json!(format!("0x{OLD_NIGHT}"));
        chains["midnight1"]["merkletreehook"] = json!(format!("0x{OLD_NIGHT}"));
        let error = check(chains, &known_list()).unwrap_err().to_string();
        assert_eq!(
            error,
            format!(
                "registry address check failed: midnight.night is 0x{OLD_NIGHT}, the known list has {NIGHT} (deployment \"August 2026\")"
            )
        );
    }

    #[test]
    fn compares_known_values_with_or_without_prefix() {
        let mut list = known_list();
        list["deployments"][1]["midnight"]["night"] = json!(format!("0x{}", NIGHT.to_uppercase()));
        list["deployments"][1]["remote"]["mailbox"] =
            json!("00000000000000000000000000000000000000b2");
        check(august_chains(), &list).unwrap();
    }

    #[test]
    fn skips_null_fields_recorded_before_the_remote_side_exists() {
        let mut list = known_list();
        list["deployments"] = json!([{
            "name": "September 2026",
            "deployed": "2026-09-01",
            "midnight": { "night": NIGHT, "igp": IGP, "validatorAnnounce": VA },
            "remote": {
                "tokenRouter": null,
                "tokenIsm": null,
                "mailbox": null,
                "merkleTreeHook": null,
                "interchainGasPaymaster": null
            }
        }]);
        check(august_chains(), &list).unwrap();
    }

    #[test]
    fn rejects_a_malformed_known_value() {
        let mut list = known_list();
        list["deployments"][1]["remote"]["mailbox"] = json!("0x1234");
        let error = format!("{:#}", check(august_chains(), &list).unwrap_err());
        assert!(
            error.contains("expected 40 or 64"),
            "unexpected error: {error}"
        );
    }

    fn chains_reading_remote_from(from: u64) -> Value {
        let mut chains = august_chains();
        chains["test4"]["index"] = json!({ "from": from });
        chains
    }

    fn list_with_remote_deploy_block(block: u64) -> Value {
        let mut list = known_list();
        list["deployments"][1]["remoteDeployBlock"] = json!(block);
        list
    }

    #[test]
    fn passes_a_remote_start_at_or_before_the_token_deploy() {
        for from in [99, 100] {
            check(
                chains_reading_remote_from(from),
                &list_with_remote_deploy_block(100),
            )
            .unwrap();
        }
    }

    #[test]
    fn fails_a_remote_start_after_the_token_deploy() {
        let error = check(
            chains_reading_remote_from(101),
            &list_with_remote_deploy_block(100),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(
            error,
            "registry address check failed: remote index.from is 101, after block 100, which the route's token was deployed in (deployment \"August 2026\"); transfers made before it would never be seen"
        );
    }

    #[test]
    fn skips_the_start_block_with_no_deploy_block_or_no_remote_chain() {
        check(chains_reading_remote_from(101), &known_list()).unwrap();
        let mut chains = chains_reading_remote_from(101);
        chains.as_object_mut().unwrap().remove("test4");
        check(chains, &list_with_remote_deploy_block(100)).unwrap();
    }

    #[test]
    fn ignores_known_fields_the_config_does_not_carry() {
        let loaded = [LoadedAddress {
            key: "midnight.night",
            value: known_to_h256(NIGHT).unwrap(),
        }];
        compare_known_addresses(&loaded, &known()).unwrap();
    }
}
