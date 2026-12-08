import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  type SavedWallet,
  WalletPartError,
  WalletStateFile,
  type WalletStateOptions,
} from './wallet-state.js';

const ADDRESS = 'mn_addr_undeployed1wallet';
const NETWORK = 'undeployed';
const INDEXER = 'http://127.0.0.1:8088/api/v3/graphql';
const FROM_SCRATCH = 'so the wallet syncs from the start of the chain';

const WALLET: SavedWallet = {
  shielded: 'shielded-1',
  unshielded: 'unshielded-1',
  dust: 'dust-1',
};
const LATER: SavedWallet = {
  shielded: 'shielded-2',
  unshielded: 'unshielded-2',
  dust: 'dust-2',
};

// An indexer holding these blocks by height; its latest is the highest.
function indexerWith(
  blocks: Record<number, string>,
): WalletStateOptions['block'] {
  return async (height) => {
    const at = height ?? Math.max(...Object.keys(blocks).map(Number));
    const hash = blocks[at];
    return hash === undefined ? null : { height: at, hash };
  };
}

const reads = (wallet: SavedWallet) => async () => wallet;
const answers = async () => true;
const silent = async () => false;

describe('WalletStateFile', () => {
  let dir: string;
  let logs: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-state-'));
    logs = [];
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const folder = () => path.join(dir, 'wallet-state');
  const file = () => path.join(folder(), `${ADDRESS}.json`);
  const savedFile = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

  function options(
    overrides: Partial<WalletStateOptions> = {},
  ): WalletStateOptions {
    return {
      dir: folder(),
      address: ADDRESS,
      networkId: NETWORK,
      indexer: INDEXER,
      block: indexerWith({ 9: 'hash-9', 10: 'hash-10' }),
      log: (message) => logs.push(message),
      ...overrides,
    };
  }

  // A file an earlier command saved at block 10.
  async function savedEarlier(fields: Record<string, unknown> = {}) {
    const state = await WalletStateFile.open(options({ log: () => {} }));
    await state.save(reads(WALLET));
    if (Object.keys(fields).length > 0) {
      fs.writeFileSync(file(), JSON.stringify({ ...savedFile(), ...fields }));
    }
  }

  describe('open', () => {
    it('syncs from scratch when nothing is saved', async () => {
      const state = await WalletStateFile.open(options());
      expect(state.restored).to.equal(false);
      expect(state.saved).to.equal(undefined);
      expect(logs).to.deep.equal([
        `no saved wallet state in ${file()}, ${FROM_SCRATCH}`,
      ]);
    });

    it('starts from the state an earlier command saved', async () => {
      await savedEarlier();
      const state = await WalletStateFile.open(options());
      expect(state.restored).to.equal(true);
      expect(state.saved).to.deep.equal(WALLET);
      expect(logs).to.deep.equal([
        `syncing the wallet from its state saved at block 10 in ${file()}`,
      ]);
    });

    const passedOver: [string, Record<string, unknown>, string][] = [
      ['in another format', { format: 2 }, 'is in another format'],
      ['missing a part', { wallet: { shielded: 'x' } }, 'is unreadable'],
      [
        'for another network',
        { networkId: 'preview' },
        'is for network preview',
      ],
      [
        'from another indexer',
        { indexer: 'http://other/api/v3/graphql' },
        'was saved from indexer http://other/api/v3/graphql',
      ],
    ];
    for (const [what, fields, why] of passedOver) {
      it(`passes over a state ${what}`, async () => {
        await savedEarlier(fields);
        const state = await WalletStateFile.open(options());
        expect(state.restored).to.equal(false);
        expect(state.saved).to.equal(undefined);
        expect(logs).to.deep.equal([
          `the saved wallet state in ${file()} ${why}, ${FROM_SCRATCH}`,
        ]);
      });
    }

    it('passes over a file that is not JSON', async () => {
      await savedEarlier();
      fs.writeFileSync(file(), '{"format": 1, "wal');
      const state = await WalletStateFile.open(options());
      expect(state.restored).to.equal(false);
      expect(logs).to.deep.equal([
        `the saved wallet state in ${file()} is unreadable, ${FROM_SCRATCH}`,
      ]);
    });

    const blockChecks: [string, WalletStateOptions['block'], string][] = [
      [
        'the indexer does not have',
        indexerWith({ 9: 'hash-9' }),
        'was saved at block 10, which the indexer does not have',
      ],
      [
        'that has changed on the indexer',
        indexerWith({ 10: 'hash-10-reset' }),
        'was saved at block 10, which has changed on the indexer',
      ],
      [
        'the indexer cannot be asked about',
        async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:8088');
        },
        'could not be checked against the indexer (connect ECONNREFUSED 127.0.0.1:8088)',
      ],
    ];
    for (const [what, block, why] of blockChecks) {
      it(`passes over a state saved at a block ${what}`, async () => {
        await savedEarlier();
        const state = await WalletStateFile.open(options({ block }));
        expect(state.restored).to.equal(false);
        expect(state.saved).to.equal(undefined);
        expect(logs).to.deep.equal([
          `the saved wallet state in ${file()} ${why}, ${FROM_SCRATCH}`,
        ]);
      });
    }

    it('saves over a state it passed over, as a new line of saves', async () => {
      await savedEarlier({ networkId: 'preview' });
      const before = savedFile();
      const state = await WalletStateFile.open(options());
      await state.save(reads(LATER));
      expect(savedFile().wallet).to.deep.equal(LATER);
      expect(savedFile().networkId).to.equal(NETWORK);
      expect(savedFile().lineage).to.not.equal(before.lineage);
    });

    it('never writes over a file it could not read', async () => {
      fs.mkdirSync(file(), { recursive: true });
      const state = await WalletStateFile.open(options());
      expect(state.restored).to.equal(false);
      expect(logs).to.have.length(1);
      expect(logs[0]).to.match(
        /^the saved wallet state in .+ could not be read \(.+\), so the wallet syncs from the start of the chain$/,
      );
      await state.save(reads(WALLET));
      expect(fs.statSync(file()).isDirectory()).to.equal(true);
    });

    it('syncs from scratch and saves over a state the wallet could not start from', async () => {
      await savedEarlier();
      const before = savedFile();
      const state = await WalletStateFile.open(options());
      state.notUsed('it holds the keys of another wallet');
      expect(state.restored).to.equal(false);
      expect(state.saved).to.equal(undefined);
      expect(logs[1]).to.equal(
        `the saved wallet state in ${file()} could not be used (it holds the ` +
          `keys of another wallet), ${FROM_SCRATCH}`,
      );
      await state.save(reads(LATER));
      expect(savedFile().wallet).to.deep.equal(LATER);
      expect(savedFile().lineage).to.not.equal(before.lineage);
    });
  });

  describe('save', () => {
    it('writes the state for its owner alone, with what it was saved against', async () => {
      const state = await WalletStateFile.open(options());
      await state.save(reads(WALLET));
      expect(fs.statSync(file()).mode & 0o777).to.equal(0o600);
      expect(fs.statSync(folder()).mode & 0o777).to.equal(0o700);
      expect(fs.readdirSync(folder())).to.deep.equal([`${ADDRESS}.json`]);
      const saved = savedFile();
      expect(Object.keys(saved)).to.have.members([
        'format',
        'lineage',
        'networkId',
        'indexer',
        'block',
        'wallet',
      ]);
      expect(saved).to.deep.include({
        format: 1,
        networkId: NETWORK,
        indexer: INDEXER,
        block: { height: 10, hash: 'hash-10' },
        wallet: WALLET,
      });
    });

    it('saves the indexer without its token, and the next command starts from it', async () => {
      const indexer = `${INDEXER}?project_id=preprodSecret1`;
      const state = await WalletStateFile.open(options({ indexer }));
      await state.save(reads(WALLET));
      const text = fs.readFileSync(file(), 'utf8');
      expect(text).not.to.contain('preprodSecret1');
      expect(JSON.parse(text).indexer).to.equal(`${INDEXER}?***`);
      const next = await WalletStateFile.open(options({ indexer }));
      expect(next.saved).to.deep.equal(WALLET);
    });

    it('keeps the last save whole when a save fails', async () => {
      await savedEarlier();
      const before = fs.readFileSync(file(), 'utf8');
      const state = await WalletStateFile.open(options());
      await state.save(async () => {
        throw new Error('serialize failed');
      });
      expect(fs.readFileSync(file(), 'utf8')).to.equal(before);
      expect(fs.readdirSync(folder())).to.deep.equal([`${ADDRESS}.json`]);
      expect(logs[1]).to.equal(
        `wallet state not saved in ${file()}: serialize failed`,
      );
    });

    it('saves one at a time, in the order asked', async () => {
      const state = await WalletStateFile.open(options());
      const slowly = async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return WALLET;
      };
      await Promise.all([state.save(slowly), state.save(reads(LATER))]);
      expect(savedFile().wallet).to.deep.equal(LATER);
      expect(logs.slice(1)).to.deep.equal([]);
    });

    it('never writes over a save another command made after it read the file', async () => {
      await savedEarlier();
      const first = await WalletStateFile.open(options());
      const second = await WalletStateFile.open(options());
      await second.save(reads(LATER));
      await first.save(reads(WALLET));
      expect(savedFile().wallet).to.deep.equal(LATER);
      expect(logs).to.include(
        `wallet state not saved: another command saved or removed ${file()} since this one read it`,
      );
      // It stays out for the rest of its run.
      await second.save(reads(LATER));
      const latest = fs.readFileSync(file(), 'utf8');
      await first.save(reads(WALLET));
      expect(fs.readFileSync(file(), 'utf8')).to.equal(latest);
    });

    it('never writes a file that another command created after it found none', async () => {
      const first = await WalletStateFile.open(options());
      const second = await WalletStateFile.open(options());
      await second.save(reads(LATER));
      await first.save(reads(WALLET));
      expect(savedFile().wallet).to.deep.equal(LATER);
    });
  });

  describe('settle', () => {
    const refusals = [
      'Custom error: 170',
      'Custom error: 195',
      'Custom error 196',
    ];
    for (const refusal of refusals) {
      it(`removes a state the node refused the coins of (${refusal})`, async () => {
        await savedEarlier();
        const state = await WalletStateFile.open(options());
        await state.settle(
          new Error(`1010: Invalid Transaction: ${refusal}`),
          silent,
        );
        expect(fs.existsSync(file())).to.equal(false);
        expect(logs[1]).to.equal(
          `removed the saved wallet state in ${file()}, since the failure was ` +
            "in the wallet's own part: the next command syncs the wallet from " +
            'the start of the chain',
        );
        await state.save(reads(LATER));
        expect(fs.existsSync(file())).to.equal(false);
      });
    }

    it('finds the refusal deep in the cause chain', async () => {
      await savedEarlier();
      const state = await WalletStateFile.open(options());
      const refused = new Error('submitTx failed', {
        cause: new Error('Transaction submission error', {
          cause: new Error('Invalid Transaction: Custom error: 195'),
        }),
      });
      await state.settle(refused, silent);
      expect(fs.existsSync(file())).to.equal(false);
    });

    it('removes a state whose wallet part failed while the indexer answered', async () => {
      await savedEarlier();
      const state = await WalletStateFile.open(options());
      await state.settle(
        new WalletPartError('the wallet could not balance the transaction: x'),
        answers,
      );
      expect(fs.existsSync(file())).to.equal(false);
    });

    it('finds the wallet part in the text midnight-js passes a failure on as', async () => {
      await savedEarlier();
      const state = await WalletStateFile.open(options());
      const passedOn = new Error('balanceTx failed', {
        cause: new Error(
          'WalletPartError: the wallet could not balance the transaction: x',
        ),
      });
      await state.settle(passedOn, answers);
      expect(fs.existsSync(file())).to.equal(false);
    });

    it('keeps a state whose wallet part failed while the indexer did not answer', async () => {
      await savedEarlier();
      const before = fs.readFileSync(file(), 'utf8');
      const state = await WalletStateFile.open(options());
      await state.settle(
        new WalletPartError('the wallet could not balance the transaction: x'),
        silent,
      );
      expect(fs.readFileSync(file(), 'utf8')).to.equal(before);
      expect(logs[1]).to.equal(
        `kept the saved wallet state in ${file()}: nothing in the failure points at it`,
      );
    });

    const elsewhere: [string, Error][] = [
      [
        "a contract's refusal",
        new Error('failed assert: caller is not the owner'),
      ],
      ['a failed proof', new Error('ProofServerError: proving failed: 500')],
      [
        'a transaction recorded as failed',
        new Error('transaction 00ab was recorded on chain as FailFallible'),
      ],
      [
        'a call built on state that changed first',
        new Error('Invalid Transaction: Custom error: 104'),
      ],
      ['an unreachable node', new Error('connect ECONNREFUSED 127.0.0.1:9944')],
      [
        'a refusal code that only starts the same',
        new Error('Custom error: 1950'),
      ],
    ];
    for (const [what, error] of elsewhere) {
      it(`keeps the state after ${what} as it was`, async () => {
        await savedEarlier();
        const before = fs.readFileSync(file(), 'utf8');
        let asked = false;
        const state = await WalletStateFile.open(options());
        await state.settle(error, async () => {
          asked = true;
          return true;
        });
        expect(fs.readFileSync(file(), 'utf8')).to.equal(before);
        expect(asked).to.equal(false);
        expect(logs.slice(1)).to.deep.equal([
          `kept the saved wallet state in ${file()}: nothing in the failure points at it`,
        ]);
      });
    }

    it('never removes a state synced from scratch in the same command', async () => {
      const state = await WalletStateFile.open(options());
      await state.save(reads(WALLET));
      await state.settle(new Error('Custom error: 195'), answers);
      expect(savedFile().wallet).to.deep.equal(WALLET);
      expect(logs).to.deep.equal([
        `no saved wallet state in ${file()}, ${FROM_SCRATCH}`,
      ]);
    });

    it('removes a save another command made from the same state, which then stays out', async () => {
      await savedEarlier();
      const failing = await WalletStateFile.open(options());
      const other = await WalletStateFile.open(options());
      await other.save(reads(LATER));
      await failing.settle(new Error('Custom error: 195'), answers);
      expect(fs.existsSync(file())).to.equal(false);
      await other.save(reads(LATER));
      expect(fs.existsSync(file())).to.equal(false);
    });

    it('leaves a state another command synced from scratch', async () => {
      await savedEarlier();
      const failing = await WalletStateFile.open(options());
      const fresh = await WalletStateFile.open(options({ log: () => {} }));
      fresh.notUsed('it holds the keys of another wallet');
      await fresh.save(reads(LATER));
      await failing.settle(new Error('Custom error: 195'), answers);
      expect(savedFile().wallet).to.deep.equal(LATER);
      expect(logs[1]).to.equal(
        `the failure was in the wallet's own part, but ${file()} no longer ` +
          'holds the state this command started from, so it stays',
      );
    });

    it('settles a removed state once', async () => {
      await savedEarlier();
      const state = await WalletStateFile.open(options());
      await state.settle(new Error('Custom error: 195'), answers);
      await state.settle(new Error('Custom error: 195'), answers);
      expect(logs).to.have.length(2);
    });
  });
});
