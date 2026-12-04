import type { ResolvedValidatorSet } from '../ism/validators.js';

// Wire-format precision of warp transfer amounts, meaning the max decimals in
// the route rather than the remote chain's local token decimals. Check the
// contracts repo's Scale module before changing this.
export const MESSAGE_DECIMALS = 18n;

// NIGHT's own decimals. night seals them at deploy and scales every amount by
// them, so no other value is deployed.
export const NIGHT_DECIMALS = 6;

const UINT128_MAX = (1n << 128n) - 1n;

export interface NightConstructorInputs {
  ownerId: Uint8Array;
  instanceSalt: Uint8Array;
  domainId: bigint;
  // The one origin chain whose validators the constructor takes; the other
  // origins are set by the owner after the deploy.
  initialOrigin: bigint;
  validatorSet: ResolvedValidatorSet;
  localDecimals: bigint;
  // Per-transfer limit in local NIGHT units; 0 means no limit.
  maxTransferAmount: bigint;
}

// `maxTransferAmount` arrives from the core deploy config as a decimal string
// or number. Left out, night would be deployed with no limit and nobody would
// have chosen that, so no limit has to be written, as '0'.
export function parseMaxTransferAmount(
  value: string | number | undefined,
): bigint {
  if (value === undefined) {
    throw new Error(
      'maxTransferAmount is missing from the config: set the most one ' +
        "transfer may move, in local NIGHT units, or '0' for no limit",
    );
  }
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `maxTransferAmount must be a non-negative integer in local NIGHT units, got ${JSON.stringify(value)}`,
    );
  }
  const amount = BigInt(text);
  if (amount > UINT128_MAX) {
    throw new Error(`maxTransferAmount ${text} does not fit in Uint<128>`);
  }
  return amount;
}

// The night constructor's positional arguments, in contract order.
export function nightConstructorArgs(
  inputs: NightConstructorInputs,
): unknown[] {
  return [
    inputs.ownerId,
    inputs.instanceSalt,
    inputs.domainId,
    inputs.initialOrigin,
    inputs.validatorSet.paddedKeys,
    inputs.validatorSet.count,
    inputs.validatorSet.threshold,
    inputs.localDecimals,
    MESSAGE_DECIMALS,
    inputs.maxTransferAmount,
  ];
}
