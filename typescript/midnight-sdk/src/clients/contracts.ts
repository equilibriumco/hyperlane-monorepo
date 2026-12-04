import {
  createCircuitContext,
  dummyContractAddress,
  emptyZswapLocalState,
  type CircuitContext,
  type ConstructorContext,
  type ConstructorResult,
} from '@midnight-ntwrk/compact-runtime';

import { userPkEither } from '../deploy/owner-state.js';
import { createIgpWitnesses } from '../witnesses/igp-witnesses.js';
import { createScaleWitnesses } from '../witnesses/scale-witnesses.js';

export type ContractModule = {
  Contract: new (witnesses: Record<string, unknown>) => {
    circuits: Record<
      string,
      (
        ctx: unknown,
        ...args: unknown[]
      ) => Promise<{ result: unknown; context: CircuitContext }>
    >;
    initialState(
      ctx: ConstructorContext,
      ...args: unknown[]
    ): Promise<ConstructorResult>;
  };
  pureCircuits: {
    // ZOwnablePK owner id: hash of the owner's public key and secret nonce.
    computeOwnerId(pk: unknown, nonce: Uint8Array): Uint8Array;
    // night only: the slots a validator set is padded to.
    maxValidators?(): bigint;
  } & Record<string, unknown>;
};

export type MidnightContractName = 'night' | 'igp' | 'validator-announce';

const moduleCache = new Map<MidnightContractName, Promise<ContractModule>>();

// Resolved relative to this file so the same path works from src (tsx) and
// dist (built package).
export function loadContractModule(
  name: MidnightContractName,
): Promise<ContractModule> {
  let cached = moduleCache.get(name);
  if (!cached) {
    const url = new URL(
      `../../artifacts/${name}/contract/index.js`,
      import.meta.url,
    );
    cached = import(url.href).then((mod) => mod as ContractModule);
    moduleCache.set(name, cached);
  }
  return cached;
}

// Read-only circuit execution never invokes the ownership witness, so an
// all-zero nonce is fine outside owner-gated calls.
export function buildNightWitnesses(
  secretNonce: Uint8Array = new Uint8Array(32),
): Record<string, unknown> {
  return {
    ...createScaleWitnesses({ secretNonce }),
    wit_secretNonce(ctx: {
      privateState: { secretNonce: Uint8Array };
    }): [{ secretNonce: Uint8Array }, Uint8Array] {
      return [ctx.privateState, ctx.privateState.secretNonce];
    },
  };
}

export function buildIgpWitnesses(
  secretNonce: Uint8Array = new Uint8Array(32),
): Record<string, unknown> {
  return {
    ...createIgpWitnesses({ secretNonce }),
    wit_secretNonce(ctx: {
      privateState: { secretNonce: Uint8Array };
    }): [{ secretNonce: Uint8Array }, Uint8Array] {
      return [ctx.privateState, ctx.privateState.secretNonce];
    },
  };
}

export function buildVaWitnesses(): Record<string, unknown> {
  return {
    wit_secretNonce(ctx: {
      privateState: { secretNonce: Uint8Array };
    }): [{ secretNonce: Uint8Array }, Uint8Array] {
      return [ctx.privateState, ctx.privateState.secretNonce];
    },
  };
}

export function witnessesFor(
  name: MidnightContractName,
): Record<string, unknown> {
  switch (name) {
    case 'night':
      return buildNightWitnesses();
    case 'igp':
      return buildIgpWitnesses();
    case 'validator-announce':
      return buildVaWitnesses();
  }
}

export const MIDNIGHT_CONTRACTS: readonly MidnightContractName[] = [
  'night',
  'igp',
  'validator-announce',
];

/** The owner id `transferOwnership` takes for this coin public key and nonce. */
export async function ownerIdOf(
  contract: MidnightContractName,
  owner: { coinPublicKey: Uint8Array; secretNonce: Uint8Array },
): Promise<Uint8Array> {
  const module = await loadContractModule(contract);
  return module.pureCircuits.computeOwnerId(
    userPkEither(owner.coinPublicKey),
    owner.secretNonce,
  );
}

// The probe below never lands, so any id other than zero will do.
const PROBE_OWNER_ID = new Uint8Array(32).fill(1);

/**
 * Whether this coin public key and secret nonce pass the contract's owner
 * check on this state. It runs `transferOwnership`, the owner-only circuit
 * every contract has, locally: nothing is proved or sent.
 */
export async function passesOwnerCheck(
  contract: MidnightContractName,
  stateData: unknown,
  owner: { coinPublicKey: Uint8Array; secretNonce: Uint8Array },
): Promise<boolean> {
  const module = await loadContractModule(contract);
  const circuit = new module.Contract(witnessesFor(contract)).circuits
    .transferOwnership;
  try {
    await circuit(
      createCircuitContext({
        circuitId: 'transferOwnership',
        contractAddress: dummyContractAddress(),
        coinPublicKeyOrZswapState: emptyZswapLocalState({
          bytes: owner.coinPublicKey,
        }),
        contractState: stateData as never,
        privateState: { secretNonce: owner.secretNonce },
      }),
      PROBE_OWNER_ID,
    );
    return true;
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes('ZOwnablePK: caller is not the owner')
    ) {
      return false;
    }
    throw err;
  }
}

// Executes a circuit locally against fetched contract state — no proof
// server, no wallet, no transaction.
export async function runReadCircuit<T>(
  module: ContractModule,
  witnesses: Record<string, unknown>,
  stateData: unknown,
  circuitId: string,
  args: unknown[] = [],
): Promise<T> {
  const contract = new module.Contract(witnesses);
  const ctx = createCircuitContext({
    circuitId,
    contractAddress: dummyContractAddress(),
    coinPublicKeyOrZswapState: emptyZswapLocalState({
      bytes: new Uint8Array(32),
    }),
    contractState: stateData as never,
    privateState: { secretNonce: new Uint8Array(32) },
  });
  const circuit = contract.circuits[circuitId];
  if (!circuit) {
    throw new Error(`circuit ${circuitId} not found on contract module`);
  }
  const { result } = await circuit(ctx, ...args);
  return result as T;
}
