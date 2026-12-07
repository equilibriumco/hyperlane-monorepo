import { expect } from 'chai';
import * as Rx from 'rxjs';

import {
  FailEntirely,
  FailFallible,
  type FinalizedTxRead,
  type PublicDataProvider,
  SucceedEntirely,
  WatchTimeoutError,
} from '@midnight-ntwrk/midnight-js-types';
import * as ledger from '@midnightntwrk/ledger-v9';
import { InsufficientDustForFeeError } from '@midnightntwrk/wallet-sdk';
import type { FacadeState } from '@midnightntwrk/wallet-sdk';

import {
  type WalletContext,
  minimumDustSpecks,
  registerNightForDust,
} from './wallet.js';

const ONE_NIGHT = 1_000_000n;

// As the wallet returns it and the indexer keys it: 00, then 32 bytes.
const REGISTRATION_ID = '00' + 'c8'.repeat(32);

function walletState(
  night: bigint,
  dust: (now: Date) => bigint,
  registered: boolean,
): FacadeState {
  return {
    isSynced: true,
    unshielded: {
      balances: { [ledger.nativeToken().raw]: night },
      availableCoins:
        night > 0n
          ? [{ meta: { registeredForDustGeneration: registered } }]
          : [],
    },
    dust: { balance: dust },
  } as unknown as FacadeState;
}

// `whileSyncing` is what the wallet shows between building the registration
// and syncing the block that holds it.
// `feeShortfall`, when set, is what the first registration attempt throws
// because the new NIGHT has not yet generated the DUST for its own fee.
function coldWallet(
  night: bigint,
  dustAfterSync: (now: Date) => bigint,
  whileSyncing: 'no NIGHT' | 'old coins',
  feeShortfall?: InsufficientDustForFeeError,
): {
  ctx: WalletContext;
  registrations: () => number;
  dustWaits: bigint[];
} {
  const state = new Rx.BehaviorSubject(walletState(night, () => 0n, false));
  let registrations = 0;
  const dustWaits: bigint[] = [];
  const ctx = {
    wallet: {
      state: () => state,
      waitForGeneratedDust: async (_utxos: unknown, required: bigint) => {
        dustWaits.push(required);
      },
      registerNightUtxosForDustGeneration: async () => {
        registrations += 1;
        if (feeShortfall && registrations === 1) throw feeShortfall;
        if (whileSyncing === 'no NIGHT') {
          state.next(walletState(0n, () => 0n, false));
        }
        return {};
      },
      finalizeRecipe: async () => ({}),
      submitTransaction: async () => {
        setTimeout(
          () => state.next(walletState(night, dustAfterSync, true)),
          10,
        );
        return REGISTRATION_ID;
      },
    },
    unshieldedKeystore: {
      getPublicKey: () => ({}),
      signDataAsync: async () => new Uint8Array(),
    },
  } as unknown as WalletContext;
  return { ctx, registrations: () => registrations, dustWaits };
}

// The status the indexer shows for a transaction, or none within the wait.
function indexerShowing(status: string | undefined): {
  txData: Pick<PublicDataProvider, 'watchForTxData'>;
  watched: { txId: string; maxWaitMs: number | undefined }[];
} {
  const watched: { txId: string; maxWaitMs: number | undefined }[] = [];
  const txData: Pick<PublicDataProvider, 'watchForTxData'> = {
    watchForTxData: async (txId, options) => {
      watched.push({ txId, maxWaitMs: options?.maxWaitMs });
      if (status === undefined) {
        throw new WatchTimeoutError(
          'watchForTxData',
          txId,
          options?.maxWaitMs ?? 0,
        );
      }
      return { txId, status } as FinalizedTxRead;
    },
  };
  return { txData, watched };
}

function feeShortfall(
  estimate: InsufficientDustForFeeError['estimate'],
): InsufficientDustForFeeError {
  return InsufficientDustForFeeError.of({
    claimableFeePayment: 1n,
    fee: 1_000n,
    estimate,
  });
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a failure');
}

describe('registerNightForDust', () => {
  const needed = minimumDustSpecks();
  const quiet = () => {};
  const applied = indexerShowing(SucceedEntirely).txData;

  for (const whileSyncing of ['no NIGHT', 'old coins'] as const) {
    it(`reads the balances only once the registration is synced, while the wallet shows ${whileSyncing}`, async () => {
      const logs: string[] = [];
      await registerNightForDust(
        coldWallet(1000n * ONE_NIGHT, () => needed, whileSyncing).ctx,
        applied,
        (message) => logs.push(message),
      );
      expect(logs).to.have.length(1);
      expect(logs[0]).to.match(/^registered the wallet NIGHT for DUST/);
    });
  }

  it('goes on once the chain recorded the registration as applied in full', async () => {
    const indexer = indexerShowing(SucceedEntirely);
    const logs: string[] = [];
    await registerNightForDust(
      coldWallet(1000n * ONE_NIGHT, () => needed, 'no NIGHT').ctx,
      indexer.txData,
      (message) => logs.push(message),
    );
    expect(indexer.watched).to.deep.equal([
      { txId: REGISTRATION_ID, maxWaitMs: 300_000 },
    ]);
    expect(logs[0]).to.match(/^registered the wallet NIGHT for DUST/);
  });

  for (const status of [FailFallible, FailEntirely]) {
    it(`stops at a registration recorded as ${status}, with the status in the error`, async () => {
      const logs: string[] = [];
      const message = await failure(
        registerNightForDust(
          coldWallet(1000n * ONE_NIGHT, () => needed, 'no NIGHT').ctx,
          indexerShowing(status).txData,
          (line) => logs.push(line),
        ),
      );
      expect(message).to.equal(
        `the wallet's DUST registration was recorded on chain as ${status}, ` +
          `transaction ${REGISTRATION_ID}: it was not applied in full, so fee ` +
          'setup stops here',
      );
      expect(logs).to.be.empty;
    });
  }

  it('stops when the indexer does not show the registration within the wait', async () => {
    const message = await failure(
      registerNightForDust(
        coldWallet(1000n * ONE_NIGHT, () => needed, 'no NIGHT').ctx,
        indexerShowing(undefined).txData,
        quiet,
      ),
    );
    expect(message).to.equal(
      `the indexer has not shown the wallet's DUST registration (transaction ` +
        `${REGISTRATION_ID}) after 300s, so whether the chain applied it is ` +
        'not known; rerun once the indexer catches up',
    );
  });

  it('sends nothing for a registered wallet with enough DUST', async () => {
    const wallet = coldWallet(1000n * ONE_NIGHT, () => needed, 'no NIGHT');
    const indexer = indexerShowing(SucceedEntirely);
    await registerNightForDust(wallet.ctx, indexer.txData, quiet);
    const logs: string[] = [];
    await registerNightForDust(wallet.ctx, indexer.txData, (message) =>
      logs.push(message),
    );
    expect(wallet.registrations()).to.equal(1);
    expect(indexer.watched).to.have.length(1);
    expect(logs).to.be.empty;
  });

  it('waits for new NIGHT to cover the registration fee, then registers', async () => {
    const wallet = coldWallet(
      1000n * ONE_NIGHT,
      () => needed,
      'no NIGHT',
      feeShortfall({ _tag: 'Reachable', seconds: 50n, at: new Date() }),
    );
    const logs: string[] = [];
    await registerNightForDust(wallet.ctx, applied, (message) =>
      logs.push(message),
    );
    expect(wallet.dustWaits).to.deep.equal([1_000n]);
    expect(wallet.registrations()).to.equal(2);
    expect(logs[0]).to.equal(
      'waiting ~50s for the wallet NIGHT to cover the DUST registration fee',
    );
  });

  for (const [estimate, advice] of [
    [{ _tag: 'Reachable', seconds: 600n, at: new Date() }, 'retry in ~600s'],
    [{ _tag: 'Unreachable', reason: 'ExceedsCap' }, 'fund it with more NIGHT'],
  ] as const) {
    it(`fails on a registration fee its NIGHT cannot cover in time: ${advice}`, async () => {
      const wallet = coldWallet(
        1000n * ONE_NIGHT,
        () => needed,
        'no NIGHT',
        feeShortfall(estimate),
      );
      const message = await failure(
        registerNightForDust(wallet.ctx, applied, quiet),
      );
      expect(message).to.match(/^not enough DUST to register/);
      expect(message.endsWith(` — ${advice}.`)).to.equal(true);
      expect(wallet.dustWaits).to.be.empty;
    });
  }

  it('waits out a DUST shortfall that ends within the wait limit', async () => {
    const ready = Date.now() + 500;
    const logs: string[] = [];
    await registerNightForDust(
      coldWallet(
        1000n * ONE_NIGHT,
        (now) => (now.getTime() >= ready ? needed : needed - 1n),
        'no NIGHT',
      ).ctx,
      applied,
      (message) => logs.push(message),
    );
    expect(logs.slice(1)).to.deep.equal(['waiting ~1s for DUST to cover fees']);
  }).timeout(5000);

  it('fails with the wait time when the DUST is further off than the limit', async () => {
    // About an hour for the default floor at the ledger's default rate.
    const message = await failure(
      registerNightForDust(
        coldWallet(10n * ONE_NIGHT, () => 0n, 'no NIGHT').ctx,
        applied,
        quiet,
      ),
    );
    expect(message).to.match(/ 10000000 micro-NIGHT .* retry in ~\d+s\.$/);
  });

  it('asks for more NIGHT when its DUST cap is under the floor', async () => {
    const message = await failure(
      registerNightForDust(
        coldWallet(1n, () => 0n, 'no NIGHT').ctx,
        applied,
        quiet,
      ),
    );
    expect(message).to.match(/ fund it with more NIGHT\.$/);
  });
});
