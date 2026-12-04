import { FailFallible } from '@midnight-ntwrk/midnight-js-types';

// A transfer out reads night's message nonce and a gas payment reads the IGP's
// payment count, so of two built on the same state only one goes through. How
// the other one ends depends on the chain's limits.
//
// Where a call fits the part of a transaction the node runs before taking it,
// as on a local devnet with raised limits, the node refuses it: on submit with
// error 104 when the first is already in a block, or by dropping it from its
// pool when both were waiting there. Where it does not fit, as on preview,
// the call rides in the part that can fail after the fee is taken, and the
// chain records the transaction as failed: its fee is spent, and the call and
// the NIGHT sent with it move nothing.
//
// A refusal on submit and a recorded failure are sent again: the first never
// left the node and the second is final. A dropped one is not, since other
// nodes may hold it and a fork can still put it in a block.
const STALE_STATE_REFUSAL = /Invalid Transaction: Custom error: 104\b/;

// midnight-js's code for a transaction the chain recorded as failed.
const TX_FAILED_CODE = 'MIDNIGHT_JS_C_TX_FAILED';

const MAX_CAUSE_DEPTH = 8;

export type StaleStateFailure = {
  /** The words that name it. */
  reason: string;
  /** Whether it reached a block, and so paid its fee. */
  landed: boolean;
};

function recordedAsFailed(err: Error): string | undefined {
  const { code, record } = err as {
    code?: unknown;
    record?: { status?: unknown; txId?: unknown };
  };
  if (code !== TX_FAILED_CODE || record?.status !== FailFallible) {
    return undefined;
  }
  return `recorded on chain as ${FailFallible}, transaction ${String(record.txId)}`;
}

// How the error names a call that lost to a newer state, when it is one.
export function staleStateFailure(err: unknown): StaleStateFailure | undefined {
  let current: unknown = err;
  for (let i = 0; current instanceof Error && i < MAX_CAUSE_DEPTH; i++) {
    const refused = STALE_STATE_REFUSAL.exec(current.message);
    if (refused) return { reason: refused[0], landed: false };
    const failed = recordedAsFailed(current);
    if (failed) return { reason: failed, landed: true };
    current = current.cause;
  }
  return undefined;
}

export type StaleStateResendDeps<T> = {
  send: () => Promise<T>;
  /** Marks the contract's newest state the indexer serves. */
  stateMark: () => Promise<string | undefined>;
  /** Sends in all, the first one included. */
  sends: number;
  settleMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  onResend: (send: number, failure: StaleStateFailure) => void;
};

export async function sendWithStaleStateResend<T>(
  deps: StaleStateResendDeps<T>,
): Promise<T> {
  for (let send = 1; ; send++) {
    const mark = await deps.stateMark();
    try {
      return await deps.send();
    } catch (err) {
      const failure = staleStateFailure(err);
      if (send >= deps.sends || failure === undefined) throw err;
      deps.onResend(send, failure);
      await awaitNewerState(mark, deps, err);
    }
  }
}

// Built again on the state it lost for, the call would lose again.
async function awaitNewerState<T>(
  mark: string | undefined,
  deps: StaleStateResendDeps<T>,
  failure: unknown,
): Promise<void> {
  const deadline = deps.now() + deps.settleMs;
  while ((await deps.stateMark()) === mark) {
    if (deps.now() >= deadline) {
      const reason =
        failure instanceof Error ? failure.message : String(failure);
      throw new Error(
        `${reason} (the indexer served no newer state of the contract ` +
          `${deps.settleMs / 1000} s later, so it was not sent again)`,
        { cause: failure },
      );
    }
    await deps.sleep(deps.pollMs);
  }
}
