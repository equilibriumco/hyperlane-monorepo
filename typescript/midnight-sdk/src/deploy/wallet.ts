/**
 * Builds the WalletFacade (shielded, unshielded, and dust sub-wallets) from an
 * HD seed. The unshielded keystore signs unshielded-offer inputs and pays fees
 * in DUST generated from registered NIGHT UTXOs.
 */
import * as Rx from 'rxjs';
import { WebSocket } from 'ws';

import {
  type PublicDataProvider,
  SucceedEntirely,
  WatchTimeoutError,
} from '@midnight-ntwrk/midnight-js-types';
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  DustWallet,
  InMemoryTransactionHistoryStorage,
  IndexerLiveness,
  PublicKey,
  ShieldedWallet,
  UnshieldedWallet,
  WalletEntrySchema,
  WalletFacade,
  WalletSeeds,
  createKeystore,
  isInsufficientDustForFeeError,
  mergeWalletEntries,
} from '@midnightntwrk/wallet-sdk';
import type { FacadeState, UnshieldedAddress } from '@midnightntwrk/wallet-sdk';

import { sleep } from '@hyperlane-xyz/utils';

import { type SavedWallet, WalletPartError } from './wallet-state.js';

// The wallet SDK drives indexer subscriptions off a global WebSocket, which
// Node does not have.
// @ts-expect-error — DOM WebSocket vs `ws` types differ but the runtime agrees.
globalThis.WebSocket ??= WebSocket;

export interface WalletEndpoints {
  indexer: string;
  indexerWs: string;
  node: string;
  proofServer: string;
}

/**
 * The dust sub-wallet adds this to every fee it computes, so a wallet holding
 * less cannot balance any transaction at all. It is a floor, not an estimate: a
 * large deploy needs more, and `MIDNIGHT_MIN_DUST_SPECKS` raises the bar.
 */
const DUST_FEE_OVERHEAD_SPECKS = 300_000_000_000_000n;

/** How long fee setup waits for DUST before failing with what to do instead. */
const DUST_WAIT_LIMIT_MS = 5 * 60_000;

/** DUST a wallet must hold before a transaction can be balanced. */
export function minimumDustSpecks(): bigint {
  const raw = process.env.MIDNIGHT_MIN_DUST_SPECKS;
  if (!raw) return DUST_FEE_OVERHEAD_SPECKS;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `MIDNIGHT_MIN_DUST_SPECKS must be a whole number of specks, got "${raw}"`,
    );
  }
  return BigInt(raw);
}

export type WalletContext = Awaited<ReturnType<typeof createWallet>>;

// The three sub-wallets' seeds, from the first address of the first account.
function seedsOf(seedHex: string): WalletSeeds {
  return WalletSeeds.fromMasterSeed(Buffer.from(seedHex, 'hex'));
}

function unshieldedKeystoreOf(seeds: WalletSeeds, networkId: string) {
  return createKeystore(
    { kind: 'schnorr', secret: seeds.unshielded },
    networkId,
  );
}

/**
 * Derive just the unshielded keystore, which is enough for a synchronous signer
 * address without starting or syncing a full wallet.
 */
export function deriveUnshieldedKeystore(seedHex: string, networkId: string) {
  return unshieldedKeystoreOf(seedsOf(seedHex), networkId);
}

function coinPublicKeyOf(seeds: WalletSeeds): string {
  const keys = ledger.ZswapSecretKeys.fromSeed(seeds.shielded);
  try {
    return keys.coinPublicKey;
  } finally {
    keys.clear();
  }
}

/**
 * The shielded coin public key a contract sees as `ownPublicKey()` for this
 * wallet, derived the way the shielded wallet starts, without a sync.
 */
export function coinPublicKeyFromSeed(seedHex: string): string {
  return coinPublicKeyOf(seedsOf(seedHex));
}

/** The public keys a restored wallet's three parts were synced for. */
export interface RestoredKeys {
  shielded: { coinPublicKey: { toHexString(): string } };
  unshielded: { address: { hexString: string } };
  dust: { publicKey: bigint };
}

/** Whether a saved state was synced for this seed's keys. */
export function holdsSeedKeys(
  seedHex: string,
  networkId: string,
  restored: RestoredKeys,
): boolean {
  const seeds = seedsOf(seedHex);
  const dustKey = ledger.DustSecretKey.fromSeed(seeds.dust);
  try {
    return (
      restored.shielded.coinPublicKey.toHexString() ===
        coinPublicKeyOf(seeds) &&
      restored.unshielded.address.hexString ===
        unshieldedKeystoreOf(seeds, networkId).getAddress() &&
      restored.dust.publicKey === dustKey.publicKey
    );
  } finally {
    dustKey.clear();
  }
}

/**
 * Starts the wallet from `saved` when given, so its sync goes on from there,
 * or from the start of the chain otherwise.
 */
export async function createWallet(
  seedHex: string,
  networkId: string,
  endpoints: WalletEndpoints,
  saved?: SavedWallet,
) {
  const seeds = seedsOf(seedHex);
  const unshieldedKeystore = unshieldedKeystoreOf(seeds, networkId);

  const configuration = {
    networkId,
    indexerClientConnection: {
      indexerHttpUrl: endpoints.indexer,
      indexerWsUrl: endpoints.indexerWs,
    },
    provingServerUrl: new URL(endpoints.proofServer),
    relayURL: new URL(endpoints.node.replace(/^http/, 'ws')),
    // One store for the facade and the unshielded sub-wallet: post-submit
    // bookkeeping throws when they do not share it.
    txHistoryStorage: new InMemoryTransactionHistoryStorage(
      WalletEntrySchema,
      mergeWalletEntries,
    ),
    // Fee headroom, which tx generation hits on a fresh wallet.
    costParameters: {
      additionalFeeOverhead: DUST_FEE_OVERHEAD_SPECKS,
      feeBlocksMargin: 5,
    },
  };

  // Restored and checked before the facade is built: a facade whose setup
  // fails leaves an indexer connection retrying.
  const resolved = WalletFacade.resolveConfiguration(configuration);
  const restored = saved && {
    shielded: ShieldedWallet(resolved).restore(saved.shielded),
    unshielded: UnshieldedWallet(resolved).restore(saved.unshielded),
    dust: DustWallet(resolved).restore(saved.dust),
  };
  if (restored) {
    const [shielded, unshielded, dust] = await Promise.all([
      Rx.firstValueFrom(restored.shielded.state),
      Rx.firstValueFrom(restored.unshielded.state),
      Rx.firstValueFrom(restored.dust.state),
    ]);
    if (!holdsSeedKeys(seedHex, networkId, { shielded, unshielded, dust })) {
      throw new Error('it holds the keys of another wallet');
    }
  }

  const wallet = await WalletFacade.init({
    configuration,
    shielded: (config) =>
      restored?.shielded ??
      ShieldedWallet(config).startWithSeed(seeds.shielded),
    unshielded: (config) =>
      restored?.unshielded ??
      UnshieldedWallet(config).startWithPublicKey(
        PublicKey.fromKeyStore(unshieldedKeystore),
      ),
    dust: (config) =>
      restored?.dust ?? DustWallet(config).startWithSeed(seeds.dust),
  });

  try {
    await wallet.start(seeds);
  } catch (error) {
    await wallet.stop();
    throw error;
  }

  return { wallet, unshieldedKeystore };
}

/** The wallet's three parts as the SDK serializes them, for the next start. */
export async function savedWallet(ctx: WalletContext): Promise<SavedWallet> {
  return {
    shielded: await ctx.wallet.shielded.serializeState(),
    unshielded: await ctx.wallet.unshielded.serializeState(),
    dust: await ctx.wallet.dust.serializeState(),
  };
}

/**
 * What to throw for a failure of the wallet's own part: marked as one, unless
 * its coins or DUST fall short, which a fresh sync would only show again.
 */
export function walletPartFailure(what: string, error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (isInsufficientDustForFeeError(error) || /insufficient/i.test(message)) {
    return error;
  }
  return new WalletPartError(`${what}: ${message}`, { cause: error });
}

export async function closeWallet(ctx: WalletContext): Promise<void> {
  await ctx.wallet.stop();
}

export async function waitForSync(ctx: WalletContext): Promise<FacadeState> {
  return await Rx.firstValueFrom(
    ctx.wallet.state().pipe(Rx.filter((s) => s.isSynced)),
  );
}

/**
 * Waits for the wallet to sync. False once none of its three parts has read
 * further for `quietMs` while the indexer answers and the wallet does not
 * report it behind; it waits on otherwise, as a sync from scratch does.
 */
export async function syncsWhileMoving(
  ctx: WalletContext,
  quietMs: number,
  indexerAnswers: () => Promise<boolean>,
): Promise<boolean> {
  // Only a new furthest point counts, so reading the same again is not moving.
  const furthest = [-1n, -1n, -1n];
  let indexerHolds = false;
  const synced = ctx.wallet.state().pipe(
    Rx.filter((s) => {
      indexerHolds = IndexerLiveness.blocksSyncCompletion(
        s.unshielded.progress.indexerLiveness,
      );
      let moved = false;
      [
        s.shielded.progress.appliedIndex,
        s.dust.progress.appliedIndex,
        s.unshielded.progress.appliedId,
      ].forEach((read, part) => {
        if (read > furthest[part]) {
          furthest[part] = read;
          moved = true;
        }
      });
      return moved || s.isSynced;
    }),
    // The wallet reports its state while it stands still too, so only a step
    // forward restarts the clock.
    Rx.timeout({ each: quietMs }),
    Rx.filter((s) => s.isSynced),
  );
  for (;;) {
    try {
      await Rx.firstValueFrom(synced);
      return true;
    } catch (error) {
      if (!(error instanceof Rx.TimeoutError)) throw error;
    }
    if (!indexerHolds && (await indexerAnswers())) return false;
  }
}

export async function syncedCoinPublicKeyHex(
  ctx: WalletContext,
): Promise<string> {
  const state = await waitForSync(ctx);
  return state.shielded.coinPublicKey.toHexString();
}

export async function unshieldedNightBalance(
  ctx: WalletContext,
): Promise<bigint> {
  const state = await waitForSync(ctx);
  return state.unshielded.balances[ledger.nativeToken().raw] ?? 0n;
}

export async function getUnshieldedAddress(
  ctx: WalletContext,
): Promise<UnshieldedAddress> {
  return await ctx.wallet.unshielded.getAddress();
}

/**
 * Wait until the wallet holds enough DUST to pay a fee. NIGHT generates DUST at
 * a fixed rate up to a cap, both proportional to the amount held, so when that
 * is further off than `DUST_WAIT_LIMIT_MS` the error says whether to retry
 * later or fund more NIGHT.
 */
export async function waitForDustForFees(
  ctx: WalletContext,
  log: (message: string) => void,
): Promise<void> {
  const needed = minimumDustSpecks();
  const params = ledger.LedgerParameters.initialParameters().dust;
  const deadline = Date.now() + DUST_WAIT_LIMIT_MS;
  for (;;) {
    const state = await waitForSync(ctx);
    const held = state.dust.balance(new Date());
    if (held >= needed) return;

    const night = state.unshielded.balances[ledger.nativeToken().raw] ?? 0n;
    const cap = night * params.nightDustRatio;
    const ratePerSec = night * params.generationDecayRate;
    const waitSecs =
      cap < needed ? undefined : (needed - held + ratePerSec - 1n) / ratePerSec;
    if (
      waitSecs === undefined ||
      Date.now() + Number(waitSecs) * 1000 > deadline
    ) {
      const advice =
        waitSecs === undefined
          ? 'fund it with more NIGHT'
          : `retry in ~${waitSecs}s`;
      throw new Error(
        `not enough DUST to pay fees: holds ${held} specks, needs ${needed}. ` +
          `${night} micro-NIGHT generates ${ratePerSec} specks/s up to ${cap} — ${advice}.`,
      );
    }
    log(`waiting ~${waitSecs}s for DUST to cover fees`);
    await sleep(Number(waitSecs) * 1000);
  }
}

// Registering spends the NIGHT and creates it again, so until the wallet syncs
// the block that holds the registration it may show no NIGHT or the old coins.
// The indexer has shown that block by now, so a wallet that does not sync it
// in time is stuck in its own part.
async function waitForRegistration(ctx: WalletContext): Promise<void> {
  await Rx.firstValueFrom(
    ctx.wallet.state().pipe(
      Rx.filter(
        (s) =>
          s.isSynced &&
          (s.unshielded.balances[ledger.nativeToken().raw] ?? 0n) > 0n &&
          s.unshielded.availableCoins.every(
            (coin) => coin.meta.registeredForDustGeneration,
          ),
      ),
      Rx.timeout({
        first: DUST_WAIT_LIMIT_MS,
        with: () =>
          Rx.throwError(
            () =>
              new WalletPartError(
                `wallet has not synced its DUST registration after ` +
                  `${DUST_WAIT_LIMIT_MS / 1000}s; rerun once the indexer catches up`,
              ),
          ),
      }),
    ),
  );
}

// A first registration pays its own fee from the DUST its NIGHT has generated
// so far, so NIGHT that has just arrived cannot register yet.
async function registrationRecipe(
  ctx: WalletContext,
  unregistered: FacadeState['unshielded']['availableCoins'],
  log: (message: string) => void,
) {
  const register = () =>
    ctx.wallet
      .registerNightUtxosForDustGeneration(
        unregistered,
        ctx.unshieldedKeystore.getPublicKey(),
        (payload) => ctx.unshieldedKeystore.signDataAsync(payload),
      )
      .catch((error: unknown) => {
        throw walletPartFailure(
          'the wallet could not register its NIGHT for DUST',
          error,
        );
      });
  try {
    return await register();
  } catch (error) {
    if (!isInsufficientDustForFeeError(error)) throw error;
    const { estimate } = error;
    if (
      estimate._tag === 'Unreachable' ||
      Number(estimate.seconds) * 1000 > DUST_WAIT_LIMIT_MS
    ) {
      const advice =
        estimate._tag === 'Unreachable'
          ? 'fund it with more NIGHT'
          : `retry in ~${estimate.seconds}s`;
      throw new Error(
        `not enough DUST to register the wallet NIGHT for DUST generation: ` +
          `the fee is ${error.fee} specks, its NIGHT has generated ` +
          `${error.claimableFeePayment} — ${advice}.`,
      );
    }
    log(
      `waiting ~${estimate.seconds}s for the wallet NIGHT to cover the DUST registration fee`,
    );
    await ctx.wallet.waitForGeneratedDust(unregistered, error.fee, {
      timeoutMs: Number(estimate.seconds) * 1000 + 60_000,
    });
    return register();
  }
}

// The wallet's submit returns once the node calls the registration final,
// which says nothing of whether the chain applied it.
async function requireAppliedInFull(
  txData: Pick<PublicDataProvider, 'watchForTxData'>,
  txId: string,
): Promise<void> {
  const recorded = await txData
    .watchForTxData(txId, { maxWaitMs: DUST_WAIT_LIMIT_MS })
    .catch((error: unknown) => {
      if (!(error instanceof WatchTimeoutError)) throw error;
      throw new Error(
        `the indexer has not shown the wallet's DUST registration (transaction ` +
          `${txId}) after ${DUST_WAIT_LIMIT_MS / 1000}s, so whether the chain ` +
          `applied it is not known; rerun once the indexer catches up`,
        { cause: error },
      );
    });
  if (recorded.status !== SucceedEntirely) {
    throw new Error(
      `the wallet's DUST registration was recorded on chain as ` +
        `${recorded.status}, transaction ${txId}: it was not applied in full, ` +
        `so fee setup stops here`,
    );
  }
}

/**
 * Register the wallet's unregistered NIGHT UTXOs for DUST generation, then wait
 * for enough DUST to pay a fee. Idempotent.
 */
export async function registerNightForDust(
  ctx: WalletContext,
  txData: Pick<PublicDataProvider, 'watchForTxData'>,
  log: (message: string) => void,
): Promise<void> {
  const state = await waitForSync(ctx);

  const unregistered = state.unshielded.availableCoins.filter(
    (coin) => coin.meta.registeredForDustGeneration === false,
  );

  if (unregistered.length > 0) {
    const recipe = await registrationRecipe(ctx, unregistered, log);
    const finalized = await ctx.wallet.finalizeRecipe(recipe);
    await requireAppliedInFull(
      txData,
      await ctx.wallet.submitTransaction(finalized),
    );
    log(
      'registered the wallet NIGHT for DUST; waiting for the wallet to sync it',
    );
    await waitForRegistration(ctx);
  }

  await waitForDustForFees(ctx, log);
}
