//! Startup check for a relayer that delivers into Midnight.

use eyre::{bail, Result};
use hyperlane_base::settings::ChainConnectionConf;

use super::{GasPaymentEnforcementPolicy, RelayerSettings};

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
}

#[cfg(test)]
mod test {
    use hyperlane_core::config::{ConfigPath, FromRawConf};
    use serde_json::{json, Value};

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
}
