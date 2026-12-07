//! Startup checks for a relayer on a route with a Midnight chain.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use ethers::{
    abi::{parse_abi, Detokenize, Tokenize},
    contract::Contract,
    providers::Middleware,
    types::{Address, U256},
    utils::format_units,
};
use eyre::{bail, eyre, Context, Result};
use hyperlane_base::{
    settings::{ChainConf, ChainConnectionConf},
    CoreMetrics,
};
use hyperlane_core::{
    metrics::agent::decimals_by_protocol, ContractLocator, HyperlaneDomain,
    HyperlaneDomainProtocol, H256,
};
use hyperlane_ethereum::{BuildableWithProvider, ConnectionConf as EvmConnectionConf};
use hyperlane_midnight::{
    state_decode::{decode_igp_gas_data, decode_night_decimals, NightDecimals},
    MidnightIndexerClient,
};
use tracing::info;

use super::{GasPaymentEnforcementPolicy, RelayerSettings};

const FAILED: &str = "route check failed";
/// The gas of the delivery each IGP is priced on, before its overhead.
const REFERENCE_DELIVERY_GAS: u64 = 100_000;
/// IGP exchange rates are fixed point: this is a rate of one.
const TOKEN_EXCHANGE_RATE_SCALE: u64 = 10_000_000_000;
/// That delivery has to cost from a millionth of a whole token to 10,000
/// whole tokens. Outside it, a rate or gas price was set at the wrong scale.
const PRICE_FLOOR_PARTS: u64 = 1_000_000;
const PRICE_CEILING_TOKENS: u64 = 10_000;
/// How long the start waits for each read of the Midnight indexer.
const INDEXER_READ_TIMEOUT: Duration = Duration::from_secs(60);

impl RelayerSettings {
    /// Fee quoting holds a message to the gas its delivery is reported to
    /// cost, which for a Midnight destination is the configured `deliveryGas`.
    /// Without it the figure is zero and every paid message passes, so a
    /// relayer set up that way does not start.
    pub fn check_midnight_delivery_gas(&self) -> Result<()> {
        let quotes_fees = self.gas_payment_enforcement.iter().any(|conf| {
            matches!(
                conf.policy,
                GasPaymentEnforcementPolicy::OnChainFeeQuoting { .. }
            )
        });
        if !quotes_fees {
            return Ok(());
        }
        for domain in &self.destination_chains {
            let ChainConnectionConf::Midnight(connection) = &self.chain_setup(domain)?.connection
            else {
                continue;
            };
            if connection.delivery_gas.is_zero() {
                bail!(
                    "chains.{}.deliveryGas is not set, and gasPaymentEnforcement uses \
                     onChainFeeQuoting: without it a message passes whatever it paid. Set it to \
                     the gas the origin IGP records for a Midnight delivery",
                    domain.name()
                );
            }
        }
        Ok(())
    }

    /// With a known address list, the route is read on both chains: the
    /// remote token has to give night's message amounts, and each IGP has to
    /// price a delivery to the other chain inside the window.
    pub async fn check_midnight_route(&self, metrics: &CoreMetrics) -> Result<()> {
        // Unset is handled, and warned about, by the address check.
        if self.known_addresses.is_none() {
            return Ok(());
        }
        let Some(route) = self.known_route()? else {
            return Ok(());
        };
        let (Some(midnight_domain), Some(remote_domain)) = (
            self.domains.get(&route.midnight.chain_name),
            self.domains.get(&route.remote.chain_name),
        ) else {
            return Ok(());
        };
        let midnight = self.chain_setup(midnight_domain)?;
        let remote = self.chain_setup(remote_domain)?;
        let ChainConnectionConf::Midnight(midnight_connection) = &midnight.connection else {
            return Ok(());
        };
        let ChainConnectionConf::Ethereum(remote_connection) = &remote.connection else {
            bail!(
                "{FAILED}: {} is not an EVM chain, so the route's token and IGP there cannot be \
                 read",
                remote_domain.name()
            );
        };

        let deployment = &route.deployment;
        let address = |key: &str| {
            deployment.address(key)?.ok_or_else(|| {
                eyre!(
                    "{FAILED}: deployment \"{}\" in the known list has no {key}",
                    deployment.name
                )
            })
        };
        let night = address("midnight.night")?;
        let midnight_igp = address("midnight.igp")?;
        let token = address("remote.tokenRouter")?;
        let reader = EvmRouteReader {
            token: evm_address(token, "remote.tokenRouter")?,
            igp: evm_address(
                address("remote.interchainGasPaymaster")?,
                "remote.interchainGasPaymaster",
            )?,
            midnight_domain: midnight_domain.id(),
        };

        let indexer = MidnightIndexerClient::new(midnight_connection.indexer_graphql_url.clone());
        let night_decimals = decode_night_decimals(&read_state(&indexer, night, "night").await?)
            .with_context(|| format!("{FAILED}: decoding night's decimals"))?;
        if !night_holds_nights_decimals(night_decimals) {
            bail!(
                "{FAILED}: night {night:?} was deployed with {} decimals for NIGHT, which has {}, \
                 so every amount it locks or releases is off by a power of ten",
                night_decimals.local,
                decimals_by_protocol(HyperlaneDomainProtocol::Midnight)
            );
        }
        let midnight_gas =
            decode_igp_gas_data(&read_state(&indexer, midnight_igp, "the Midnight IGP").await?)
                .with_context(|| format!("{FAILED}: decoding the Midnight IGP's gas prices"))?;
        let Some(midnight_gas) = midnight_gas.get(&remote_domain.id()) else {
            bail!(
                "{FAILED}: the Midnight IGP {midnight_igp:?} has no gas price for {} (domain {}), \
                 so a transfer from Midnight cannot be paid",
                remote_domain.name(),
                remote_domain.id()
            );
        };
        let evm = remote
            .build_ethereum(
                remote_connection,
                &ContractLocator {
                    domain: remote_domain,
                    address: token,
                },
                metrics,
                reader,
            )
            .await??;

        if !token_matches_night(
            night_decimals,
            evm.decimals,
            evm.scale_numerator,
            evm.scale_denominator,
        ) {
            bail!(
                "{FAILED}: the route's token at {:?} on {} has {} decimals and scale {}/{}, and \
                 night has {} decimals and {} on the wire, so the two do not give the same \
                 message amounts. Each token has to have 10^decimals x scale equal to the others",
                reader.token,
                remote_domain.name(),
                evm.decimals,
                evm.scale_numerator,
                evm.scale_denominator,
                night_decimals.local,
                night_decimals.message
            );
        }
        let midnight_price = check_reference_price(
            &format!("the Midnight IGP {midnight_igp:?}"),
            midnight,
            remote_domain,
            IgpGas {
                gas_limit: U256::from(REFERENCE_DELIVERY_GAS)
                    .saturating_add(U256::from(midnight_gas.gas_overhead)),
                gas_price: U256::from(midnight_gas.gas_price),
                exchange_rate: U256::from(midnight_gas.exchange_rate),
            },
        )?;
        let remote_price = check_reference_price(
            &format!("the IGP {:?} on {}", reader.igp, remote_domain.name()),
            remote,
            midnight_domain,
            evm.gas,
        )?;
        info!(
            deployment = %deployment.name,
            night_decimals = night_decimals.local,
            message_decimals = night_decimals.message,
            token_decimals = evm.decimals,
            midnight_price = %midnight_price,
            remote_price = %remote_price,
            "Route check passed"
        );
        Ok(())
    }
}

/// The list holds an EVM address left-padded to 32 bytes.
fn evm_address(value: H256, key: &str) -> Result<Address> {
    let (padding, address) = value.as_bytes().split_at(12);
    if padding.iter().any(|byte| *byte != 0) {
        bail!("{FAILED}: {key} {value:?} in the known list is not an EVM address");
    }
    Ok(Address::from_slice(address))
}

async fn read_state(indexer: &MidnightIndexerClient, address: H256, what: &str) -> Result<Vec<u8>> {
    tokio::time::timeout(
        INDEXER_READ_TIMEOUT,
        indexer.contract_state(&format!("{address:x}")),
    )
    .await
    .map_err(|_| eyre!("no answer within {} s", INDEXER_READ_TIMEOUT.as_secs()))
    .and_then(|read| read.map_err(Into::into))
    .with_context(|| format!("{FAILED}: reading {what} {address:?} from the Midnight indexer"))
}

/// The route's token and IGP on the EVM chain, read at start.
#[derive(Clone, Copy)]
struct EvmRouteReader {
    token: Address,
    igp: Address,
    midnight_domain: u32,
}

struct EvmRoute {
    decimals: u8,
    scale_numerator: U256,
    scale_denominator: U256,
    /// What the IGP charges for a delivery to Midnight.
    gas: IgpGas,
}

#[async_trait]
impl BuildableWithProvider for EvmRouteReader {
    type Output = Result<EvmRoute>;
    const NEEDS_SIGNER: bool = false;

    async fn build_with_provider<M: Middleware + 'static>(
        &self,
        provider: M,
        _conn: &EvmConnectionConf,
        _locator: &ContractLocator,
    ) -> Self::Output {
        let abi = parse_abi(&[
            "function decimals() view returns (uint8)",
            "function scaleNumerator() view returns (uint256)",
            "function scaleDenominator() view returns (uint256)",
            "function getExchangeRateAndGasPrice(uint32) view returns (uint128, uint128)",
            "function destinationGasLimit(uint32, uint256) view returns (uint256)",
        ])?;
        let provider = Arc::new(provider);
        let token = Contract::<M>::new(self.token, abi.clone(), provider.clone());
        let igp = Contract::<M>::new(self.igp, abi, provider);
        let (exchange_rate, gas_price): (U256, U256) =
            call(&igp, "getExchangeRateAndGasPrice", self.midnight_domain).await?;
        Ok(EvmRoute {
            decimals: call(&token, "decimals", ()).await?,
            scale_numerator: call(&token, "scaleNumerator", ()).await?,
            scale_denominator: call(&token, "scaleDenominator", ()).await?,
            gas: IgpGas {
                gas_limit: call(
                    &igp,
                    "destinationGasLimit",
                    (self.midnight_domain, U256::from(REFERENCE_DELIVERY_GAS)),
                )
                .await?,
                gas_price,
                exchange_rate,
            },
        })
    }
}

async fn call<M, T, D>(contract: &Contract<M>, name: &str, args: T) -> Result<D>
where
    M: Middleware + 'static,
    T: Tokenize + Send,
    D: Detokenize + Send,
{
    contract
        .method::<T, D>(name, args)?
        .call()
        .await
        .map_err(|error| {
            eyre!(
                "{FAILED}: calling {name} on {:?}: {error}",
                contract.address()
            )
        })
}

/// What an IGP charges for the reference delivery to one destination.
#[derive(Debug, Clone, Copy)]
struct IgpGas {
    /// `REFERENCE_DELIVERY_GAS` and the IGP's overhead for the destination.
    gas_limit: U256,
    gas_price: U256,
    exchange_rate: U256,
}

/// night seals NIGHT's decimals at deploy and scales every amount by them.
fn night_holds_nights_decimals(night: NightDecimals) -> bool {
    night.local == decimals_by_protocol(HyperlaneDomainProtocol::Midnight)
}

/// The CLI's rule for a route: 10^decimals x scale is the same for every
/// token. night's is 10^message decimals, whatever its own decimals are.
fn token_matches_night(
    night: NightDecimals,
    decimals: u8,
    scale_numerator: U256,
    scale_denominator: U256,
) -> bool {
    let ten = U256::from(10);
    let (Some(token), Some(message)) = (
        ten.checked_pow(decimals.into()),
        ten.checked_pow(night.message.into()),
    ) else {
        return false;
    };
    match (
        token.checked_mul(scale_numerator),
        message.checked_mul(scale_denominator),
    ) {
        (Some(token), Some(message)) => !scale_denominator.is_zero() && token == message,
        _ => false,
    }
}

/// The price an IGP quotes, in the smallest unit of the origin's native
/// token; `None` when it does not fit 256 bits.
fn reference_price(gas: IgpGas) -> Option<U256> {
    gas.gas_limit
        .checked_mul(gas.gas_price)?
        .checked_mul(gas.exchange_rate)?
        .checked_div(U256::from(TOKEN_EXCHANGE_RATE_SCALE))
}

fn price_in_window(price: U256, decimals: u32) -> bool {
    let Some(one) = U256::from(10).checked_pow(decimals.into()) else {
        return false;
    };
    let above_floor = price
        .checked_mul(U256::from(PRICE_FLOOR_PARTS))
        .is_none_or(|parts| parts >= one);
    let below_ceiling = one
        .checked_mul(U256::from(PRICE_CEILING_TOKENS))
        .is_none_or(|ceiling| price <= ceiling);
    above_floor && below_ceiling
}

/// Returns the price, in whole tokens, when it is inside the window.
fn check_reference_price(
    igp: &str,
    origin: &ChainConf,
    destination: &HyperlaneDomain,
    gas: IgpGas,
) -> Result<String> {
    let decimals = origin.native_token.decimals;
    let symbol = match origin.native_token.symbol.as_str() {
        "" => "whole tokens",
        symbol => symbol,
    };
    let price = reference_price(gas);
    if let Some(price) = price.filter(|price| price_in_window(*price, decimals)) {
        return Ok(format!("{} {symbol}", whole_tokens(price, decimals)));
    }
    let priced = price.map_or("more than 2^256 units".to_owned(), |price| {
        format!("{} {symbol}", whole_tokens(price, decimals))
    });
    bail!(
        "{FAILED}: {igp} prices a delivery of {} gas to {} (domain {}) at {priced}, outside \
         0.000001 to 10000 {symbol}. It holds gasPrice {} and tokenExchangeRate {} for it; \
         tokenExchangeRate is scaled by 1e10, so 10000000000 is a rate of one",
        gas.gas_limit,
        destination.name(),
        destination.id(),
        gas.gas_price,
        gas.exchange_rate
    );
}

fn whole_tokens(amount: U256, decimals: u32) -> String {
    match format_units(amount, decimals) {
        Ok(text) => text.trim_end_matches('0').trim_end_matches('.').to_owned(),
        Err(_) => format!("{amount} units"),
    }
}

#[cfg(test)]
mod test {
    use std::io::Write;

    use axum::{routing::post, Json, Router};
    use hyperlane_core::config::{ConfigPath, FromRawConf};
    use serde_json::{json, Value};
    use tokio::sync::Notify;

    use super::super::RawRelayerSettings;
    use super::*;

    fn settings(delivery_gas: Option<&str>, enforcement: Value) -> RelayerSettings {
        let night = format!("0x{}", "11".repeat(32));
        let mut midnight = json!({
            "name": "midnight1",
            "domainid": 12340,
            "chainid": 12340,
            "protocol": "midnight",
            "rpcurls": [{ "http": "http://localhost:9944" }],
            "gatewayurls": [{ "http": "http://localhost:8088/api/v3/graphql" }],
            "toolkitpath": std::env::current_exe().unwrap().to_str().unwrap(),
            "nativetoken": { "decimals": 6 },
            "mailbox": night,
            "merkletreehook": night,
            "interchaingaspaymaster": night,
            "validatorannounce": night,
        });
        if let Some(delivery_gas) = delivery_gas {
            midnight["deliverygas"] = json!(delivery_gas);
        }
        let raw = json!({
            "relaychains": "midnight1",
            "chains": { "midnight1": midnight },
            "gaspaymentenforcement": enforcement,
        });
        RelayerSettings::from_config_filtered(
            RawRelayerSettings(raw),
            &ConfigPath::default(),
            (),
            "relayer",
        )
        .unwrap()
    }

    fn fee_quoting() -> Value {
        json!([{ "type": "onChainFeeQuoting", "gasfraction": "1/2" }])
    }

    #[test]
    fn fee_quoting_toward_midnight_needs_a_delivery_gas() {
        for delivery_gas in [None, Some("0")] {
            let error = settings(delivery_gas, fee_quoting())
                .check_midnight_delivery_gas()
                .unwrap_err()
                .to_string();
            assert!(
                error.starts_with("chains.midnight1.deliveryGas is not set"),
                "{error}"
            );
        }
        settings(Some("250000"), fee_quoting())
            .check_midnight_delivery_gas()
            .unwrap();
    }

    #[test]
    fn other_policies_start_without_a_delivery_gas() {
        for enforcement in [
            json!([{ "type": "none" }]),
            json!([{ "type": "minimum", "payment": "1" }]),
        ] {
            settings(None, enforcement)
                .check_midnight_delivery_gas()
                .unwrap();
        }
    }

    const NIGHT_6_ON_18: NightDecimals = NightDecimals {
        local: 6,
        message: 18,
    };

    #[test]
    fn night_has_to_hold_nights_own_decimals() {
        assert!(night_holds_nights_decimals(NIGHT_6_ON_18));
        for local in [0, 18] {
            assert!(!night_holds_nights_decimals(NightDecimals {
                local,
                message: 18
            }));
        }
    }

    #[test]
    fn a_token_has_to_give_nights_message_amounts() {
        let one = U256::one();
        // The preview route: an 18 decimal synthetic with no scale.
        assert!(token_matches_night(NIGHT_6_ON_18, 18, one, one));
        // A 6 decimal token scaled up by 1e12, or a 24 decimal one scaled down.
        assert!(token_matches_night(NIGHT_6_ON_18, 6, U256::exp10(12), one));
        assert!(token_matches_night(NIGHT_6_ON_18, 24, one, U256::exp10(6)));

        assert!(!token_matches_night(NIGHT_6_ON_18, 6, one, one));
        assert!(!token_matches_night(NIGHT_6_ON_18, 18, U256::from(2), one));
        assert!(!token_matches_night(
            NightDecimals {
                local: 6,
                message: 6
            },
            18,
            one,
            one
        ));
        assert!(!token_matches_night(
            NIGHT_6_ON_18,
            18,
            U256::zero(),
            U256::zero()
        ));
        assert!(!token_matches_night(NIGHT_6_ON_18, 255, one, one));
        assert!(!token_matches_night(NIGHT_6_ON_18, 18, U256::MAX, one));
    }

    fn gas(gas_limit: u64, gas_price: u128, exchange_rate: u128) -> IgpGas {
        IgpGas {
            gas_limit: U256::from(gas_limit),
            gas_price: U256::from(gas_price),
            exchange_rate: U256::from(exchange_rate),
        }
    }

    fn in_window(gas: IgpGas, decimals: u32) -> bool {
        reference_price(gas).is_some_and(|price| price_in_window(price, decimals))
    }

    #[test]
    fn prices_the_preview_rates_inside_the_window() {
        // Midnight IGP for Sepolia: 150,000 gas at 3e8, rate 850, in NIGHT.
        let midnight = gas(150_000, 300_000_000, 850);
        assert_eq!(reference_price(midnight), Some(U256::from(3_825_000)));
        assert!(in_window(midnight, 6));
        // Sepolia IGP for Midnight: 100,000 gas at 1 gwei, rate one, in ETH.
        let sepolia = gas(100_000, 1_000_000_000, 10_000_000_000);
        assert_eq!(reference_price(sepolia), Some(U256::exp10(14)));
        assert!(in_window(sepolia, 18));
    }

    #[test]
    fn refuses_a_rate_off_by_the_exchange_rate_scale() {
        assert!(!in_window(
            gas(150_000, 300_000_000, 850 * 10_000_000_000),
            6
        ));
        assert!(!in_window(
            gas(100_000, 1_000_000_000, 10_000_000_000 * 10_000_000_000),
            18
        ));
        // The other way the rate rounds the price down to nothing.
        assert!(!in_window(gas(150_000, 300_000_000, 0), 6));
        assert!(!in_window(gas(100_000, 1_000_000_000, 1), 18));
        assert!(!in_window(gas(u64::MAX, u128::MAX, u128::MAX), 18));
    }

    #[test]
    fn takes_both_ends_of_the_window() {
        let one = U256::exp10(18);
        assert!(price_in_window(one / 1_000_000, 18));
        assert!(!price_in_window(one / 1_000_000 - 1, 18));
        assert!(price_in_window(one * 10_000, 18));
        assert!(!price_in_window(one * 10_000 + 1, 18));
        assert!(price_in_window(U256::one(), 6));
        assert!(!price_in_window(U256::zero(), 6));
        assert!(price_in_window(U256::from(10_000_000_000u64), 6));
        assert!(!price_in_window(U256::from(10_000_000_001u64), 6));
    }

    #[test]
    fn writes_prices_in_whole_tokens() {
        assert_eq!(whole_tokens(U256::from(3_825_000), 6), "3.825");
        assert_eq!(whole_tokens(U256::exp10(14), 18), "0.0001");
        assert_eq!(whole_tokens(U256::exp10(22), 18), "10000");
        assert_eq!(whole_tokens(U256::zero(), 6), "0");
    }

    fn route_settings(list: &Value, indexer: &str) -> (RelayerSettings, tempfile::NamedTempFile) {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(list.to_string().as_bytes()).unwrap();
        let night = format!("0x{}", "11".repeat(32));
        let raw = json!({
            "relaychains": "midnight1,test4",
            "knownaddresses": file.path().to_str().unwrap(),
            "chains": {
                "midnight1": {
                    "name": "midnight1",
                    "domainid": 12340,
                    "chainid": 12340,
                    "protocol": "midnight",
                    "rpcurls": [{ "http": "http://localhost:9944" }],
                    "gatewayurls": [{ "http": indexer }],
                    "toolkitpath": std::env::current_exe().unwrap().to_str().unwrap(),
                    "nativetoken": { "decimals": 6 },
                    "midnightnetworkid": "undeployed",
                    "mailbox": night,
                    "merkletreehook": night,
                    "interchaingaspaymaster": format!("0x{}", "22".repeat(32)),
                    "validatorannounce": format!("0x{}", "33".repeat(32)),
                },
                "test4": {
                    "name": "test4",
                    "domainid": 31337,
                    "chainid": 31337,
                    "protocol": "ethereum",
                    "rpcurls": [{ "http": "http://localhost:8545" }],
                    "mailbox": "0x00000000000000000000000000000000000000b2",
                    "merkletreehook": "0x00000000000000000000000000000000000000c2",
                    "interchaingaspaymaster": "0x00000000000000000000000000000000000000d2",
                    "validatorannounce": "0x00000000000000000000000000000000000000f2",
                },
            },
        });
        let settings = RelayerSettings::from_config_filtered(
            RawRelayerSettings(raw),
            &ConfigPath::default(),
            (),
            "relayer",
        )
        .unwrap();
        (settings, file)
    }

    fn route_list(token_router: Value) -> Value {
        json!({
            "route": "NIGHT/midnight1-test4",
            "midnight": { "chainName": "midnight1", "network": "devnet", "domain": 12340 },
            "remote": { "chainName": "test4", "domain": 31337 },
            "deployments": [{
                "name": "August 2026",
                "midnight": {
                    "night": "11".repeat(32),
                    "igp": "22".repeat(32),
                    "validatorAnnounce": "33".repeat(32),
                },
                "remote": {
                    "tokenRouter": token_router,
                    "mailbox": "0x00000000000000000000000000000000000000b2",
                    "merkleTreeHook": "0x00000000000000000000000000000000000000c2",
                    "interchainGasPaymaster": "0x00000000000000000000000000000000000000d2",
                },
            }],
        })
    }

    fn metrics() -> CoreMetrics {
        CoreMetrics::new("relayer", 4000, prometheus::Registry::new()).unwrap()
    }

    const NO_INDEXER: &str = "http://localhost:8088/api/v3/graphql";

    #[tokio::test]
    async fn needs_every_route_address_before_reading_the_chains() {
        let (settings, _file) = route_settings(&route_list(Value::Null), NO_INDEXER);
        let error = settings
            .check_midnight_route(&metrics())
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(
            error,
            "route check failed: deployment \"August 2026\" in the known list has no remote.tokenRouter"
        );

        let (settings, _file) = route_settings(
            &route_list(json!(format!("0x{}", "a2".repeat(32)))),
            NO_INDEXER,
        );
        let error = settings
            .check_midnight_route(&metrics())
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("route check failed: remote.tokenRouter 0xa2a2"),
            "{error}"
        );
    }

    /// Serves `app` on a free local port as the Midnight indexer.
    async fn indexer(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    fn route_to_an_evm_token() -> Value {
        route_list(json!("0x00000000000000000000000000000000000000a2"))
    }

    #[tokio::test]
    async fn passes_a_devnet_night_and_reads_the_igp_next() {
        // night's state from a devnet deployment: NIGHT's 6 decimals, 18 on the wire.
        let night_state =
            include_str!("../../../../chains/hyperlane-midnight/tests/fixtures/night-state.hex")
                .trim();
        let url = indexer(Router::new().route(
            "/",
            post(move |Json(request): Json<Value>| async move {
                let state = (request["variables"]["address"] == "11".repeat(32))
                    .then(|| json!({ "state": night_state }));
                Json(json!({ "data": { "contractAction": state } }))
            }),
        ))
        .await;
        let (settings, _file) = route_settings(&route_to_an_evm_token(), &url);

        let error = settings
            .check_midnight_route(&metrics())
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("route check failed: reading the Midnight IGP 0x2222"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn stops_when_the_indexer_does_not_answer() {
        let arrived = Arc::new(Notify::new());
        let url = indexer(Router::new().route(
            "/",
            post({
                let arrived = arrived.clone();
                move || async move {
                    arrived.notify_one();
                    std::future::pending::<()>().await
                }
            }),
        ))
        .await;
        let (settings, _file) = route_settings(&route_to_an_evm_token(), &url);
        let metrics = metrics();

        let (result, ()) = tokio::join!(settings.check_midnight_route(&metrics), async {
            // Once the indexer holds the read, the clock runs ahead to the limit.
            arrived.notified().await;
            tokio::time::pause();
        });
        let error = result.unwrap_err();
        assert!(
            error
                .to_string()
                .starts_with("route check failed: reading night 0x1111"),
            "{error}"
        );
        assert_eq!(error.root_cause().to_string(), "no answer within 60 s");
    }
}
