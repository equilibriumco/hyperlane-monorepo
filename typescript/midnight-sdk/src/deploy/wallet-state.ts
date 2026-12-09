/**
 * Every CLI command is a new process, so a wallet built from its seed would
 * sync from the start of the chain each time. Instead each wallet's synced
 * state is kept in a file between commands, one per wallet and network, and
 * used only while the indexer still has the block it was saved at. Any doubt
 * about the file means a sync from scratch, as without it.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { displayUrl, scrubUrls } from '../utils/display-url.js';

// Raised when the file's shape changes, so that older files are synced over.
const FORMAT = 1;

const FROM_SCRATCH = 'so the wallet syncs from the start of the chain';

const MAX_CAUSE_DEPTH = 8;

// The node's refusals of the wallet's own part of a transaction: a DUST spend
// it cannot verify (170), a coin it does not hold (195), DUST spent twice (196).
const WALLET_REFUSAL = /Custom error:?\s*(?:170|195|196)\b/;

/** A synced wallet's three parts, as the wallet SDK serializes them. */
export interface SavedWallet {
  shielded: string;
  unshielded: string;
  dust: string;
}

export interface IndexedBlock {
  height: number;
  hash: string;
}

/**
 * The wallet's own part failed: it could not balance a transaction or register
 * its NIGHT for DUST. midnight-js passes a provider's failure on as text that
 * starts with the class name, so the name is what marks it there.
 */
export class WalletPartError extends Error {
  override readonly name = 'WalletPartError';
}

function reason(err: unknown): string {
  return scrubUrls(err instanceof Error ? err.message : String(err));
}

// Every link of an error's cause chain as text. A failure the wallet SDK
// rejects with renders its own causes in its text.
function chainText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let i = 0; i < MAX_CAUSE_DEPTH; i++) {
    if (!(current instanceof Error)) {
      if (typeof current === 'string') parts.push(current);
      break;
    }
    try {
      parts.push(String(current));
    } catch {
      // A failure that cannot be rendered adds nothing to match on.
    }
    current = current.cause;
  }
  return parts.join('\n');
}

/**
 * Whether a failed command puts the saved state it started from in doubt. The
 * state holds only the wallet's coins, DUST and how far it has read, so it can
 * be at fault only where the wallet balances or registers, or where the node
 * refuses its coins. A contract's refusal, a failed proof, an unreachable node
 * or indexer and a transaction recorded as failed leave it as good as it was.
 */
async function savedStateInDoubt(
  err: unknown,
  indexerAnswers: () => Promise<boolean>,
): Promise<boolean> {
  const text = chainText(err);
  if (WALLET_REFUSAL.test(text)) return true;
  // A wallet that loses the indexer while it pays fails in its own part too.
  return text.includes('WalletPartError') && (await indexerAnswers());
}

interface StateFile {
  format: number;
  // New with every sync from scratch and kept by each save after it, so a
  // command can tell the saves that grew from the state it started from.
  lineage: string;
  networkId: string;
  // As displayUrl shows it, so no token reaches the file.
  indexer: string;
  // The indexer's latest block, read after the state. The state holds nothing
  // later, so while the indexer still has this block the state matches it.
  block: IndexedBlock;
  wallet: SavedWallet;
}

function parse(text: string): StateFile | 'other format' | undefined {
  let value: Partial<StateFile> | null;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (value?.format !== undefined && value.format !== FORMAT) {
    return 'other format';
  }
  const height = value?.block?.height;
  const wallet = value?.wallet;
  const valid =
    value?.format === FORMAT &&
    typeof value.lineage === 'string' &&
    typeof value.networkId === 'string' &&
    typeof value.indexer === 'string' &&
    Number.isSafeInteger(height) &&
    (height as number) >= 0 &&
    typeof value.block?.hash === 'string' &&
    typeof wallet?.shielded === 'string' &&
    typeof wallet.unshielded === 'string' &&
    typeof wallet.dust === 'string';
  return valid ? (value as StateFile) : undefined;
}

function readIfThere(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface WalletStateOptions {
  /** The folder the file goes in. */
  dir: string;
  /** The wallet's unshielded address, which embeds the network: the file's name. */
  address: string;
  networkId: string;
  /** The indexer the wallet syncs from. */
  indexer: string;
  /** The indexer's latest block, or the one at `height`; null when it has none. */
  block: (height?: number) => Promise<IndexedBlock | null>;
  log: (message: string) => void;
}

/**
 * A command writes the file only while it holds exactly what this command last
 * read or wrote there, so a save never goes over one another command made in
 * the meantime. A command removes the file only while it holds a save that grew
 * from the state this command started from, and saves nothing after that, so
 * a state put in doubt does not come back through any command.
 */
export class WalletStateFile {
  private lineage: string;
  // A file this command could not read is never written over.
  private saving: boolean;
  private dropped = false;
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    private readonly options: WalletStateOptions,
    private readonly file: string,
    // What this command last read or wrote in the file: null when there was
    // none, undefined when it could not be read.
    private text: string | null | undefined,
    private found: StateFile | undefined,
  ) {
    this.lineage = found?.lineage ?? randomUUID();
    this.saving = text !== undefined;
  }

  static async open(options: WalletStateOptions): Promise<WalletStateFile> {
    const file = path.join(options.dir, `${options.address}.json`);
    let text: string | null | undefined;
    try {
      text = readIfThere(file);
    } catch (error) {
      options.log(
        `the saved wallet state in ${file} could not be read (${reason(error)}), ${FROM_SCRATCH}`,
      );
    }
    const found =
      typeof text === 'string'
        ? await WalletStateFile.usable(options, file, text)
        : undefined;
    if (text === null) {
      options.log(`no saved wallet state in ${file}, ${FROM_SCRATCH}`);
    }
    return new WalletStateFile(options, file, text, found);
  }

  private static async usable(
    options: WalletStateOptions,
    file: string,
    text: string,
  ): Promise<StateFile | undefined> {
    const notUsed = (why: string) => {
      options.log(`the saved wallet state in ${file} ${why}, ${FROM_SCRATCH}`);
      return undefined;
    };
    const state = parse(text);
    if (state === 'other format') return notUsed('is in another format');
    if (state === undefined) return notUsed('is unreadable');
    if (state.networkId !== options.networkId) {
      return notUsed(`is for network ${state.networkId}`);
    }
    if (displayUrl(state.indexer) !== displayUrl(options.indexer)) {
      return notUsed(`was saved from indexer ${displayUrl(state.indexer)}`);
    }
    let block: IndexedBlock | null;
    try {
      block = await options.block(state.block.height);
    } catch (error) {
      return notUsed(
        `could not be checked against the indexer (${reason(error)})`,
      );
    }
    if (block === null) {
      return notUsed(
        `was saved at block ${state.block.height}, which the indexer does not have`,
      );
    }
    if (block.hash !== state.block.hash) {
      return notUsed(
        `was saved at block ${state.block.height}, which has changed on the indexer`,
      );
    }
    options.log(
      `syncing the wallet from its state saved at block ${state.block.height} in ${file}`,
    );
    return state;
  }

  /** The state to start the wallet from, or none for a sync from scratch. */
  get saved(): SavedWallet | undefined {
    return this.found?.wallet;
  }

  /** Whether this command started from the saved state. */
  get restored(): boolean {
    return this.found !== undefined;
  }

  /** The saved state could not be used after all: the wallet syncs from scratch. */
  notUsed(why: string): void {
    this.options.log(
      `the saved wallet state in ${this.file} could not be used (${why}), ${FROM_SCRATCH}`,
    );
    this.found = undefined;
    this.lineage = randomUUID();
  }

  /** Saves the wallet's state, one save at a time. Never throws. */
  save(read: () => Promise<SavedWallet>): Promise<void> {
    this.queue = this.queue.then(() => this.write(read));
    return this.queue;
  }

  private async write(read: () => Promise<SavedWallet>): Promise<void> {
    if (!this.saving) return;
    try {
      const wallet = await read();
      const block = await this.options.block();
      if (block === null) {
        throw new Error(
          `indexer ${displayUrl(this.options.indexer)} has no block yet`,
        );
      }
      const body: StateFile = {
        format: FORMAT,
        lineage: this.lineage,
        networkId: this.options.networkId,
        indexer: displayUrl(this.options.indexer),
        block,
        wallet,
      };
      const text = JSON.stringify(body);
      // The file shows the wallet's balances and which coins are its.
      fs.mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.rmSync(temp, { force: true });
      fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      try {
        // Checked and replaced with nothing awaited in between, so another
        // command can come in only between this read and the rename.
        if (!this.saving) return;
        if (readIfThere(this.file) !== this.text) {
          this.saving = false;
          this.options.log(
            `wallet state not saved: another command saved or removed ${this.file} since this one read it`,
          );
          return;
        }
        fs.renameSync(temp, this.file);
        this.text = text;
      } finally {
        fs.rmSync(temp, { force: true });
      }
    } catch (error) {
      this.options.log(
        `wallet state not saved in ${this.file}: ${reason(error)}`,
      );
    }
  }

  /**
   * After a failed command: removes the file when the failure puts the state
   * this command started from in doubt, and leaves it as it is otherwise.
   * Never throws.
   */
  async settle(
    error: unknown,
    indexerAnswers: () => Promise<boolean>,
  ): Promise<void> {
    // A state synced from scratch in this command would only be synced again.
    if (this.dropped || !this.restored) return;
    if (await savedStateInDoubt(error, indexerAnswers)) {
      this.drop();
      return;
    }
    this.options.log(
      `kept the saved wallet state in ${this.file}: nothing in the failure points at it`,
    );
  }

  private drop(): void {
    this.saving = false;
    this.dropped = true;
    try {
      const text = readIfThere(this.file);
      const current = text === null ? undefined : parse(text);
      if (typeof current !== 'object' || current.lineage !== this.lineage) {
        this.options.log(
          `the failure was in the wallet's own part, but ${this.file} no longer ` +
            'holds the state this command started from, so it stays',
        );
        return;
      }
      fs.rmSync(this.file, { force: true });
      this.options.log(
        `removed the saved wallet state in ${this.file}, since the failure was ` +
          "in the wallet's own part: the next command syncs the wallet from the start of the chain",
      );
    } catch (err) {
      this.options.log(
        `the saved wallet state in ${this.file} was not removed: ${reason(err)}`,
      );
    }
  }
}
