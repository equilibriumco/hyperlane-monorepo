/**
 * Maintenance updates signed by committee members on their own machines. An
 * update is built into a file with nothing secret in it, each holder signs it
 * with their own key file, and anyone submits it once enough signatures are
 * back. An update that replaces the committee is signed by every key it
 * brings in too, to show the key is held; those signatures are not sent.
 *
 * What a member signs is the ledger's `MaintenanceUpdate.dataToSign`: the
 * prefix `midnight:contract-maintenance-update-signing-envelope[v3]:`, then
 * the contract address, the changes and the replay counter, without the
 * signatures. Each signature goes in with `addSignature` at the signer's
 * index in the committee. The chain refuses an update whose signatures are
 * not in ascending index order, whose signature at an index is not that
 * member's, that has fewer signatures than the threshold, or whose counter is
 * not the authority's current one.
 */
import * as crypto from 'node:crypto';

import { verifierKeysEqual } from '@midnight-ntwrk/midnight-js-contracts';
import * as ledger from '@midnightntwrk/ledger-v9';
import type {
  SignatureVerifyingKey,
  SigningKey,
} from '@midnightntwrk/ledger-v9';

import {
  MIDNIGHT_CONTRACTS,
  type MidnightContractName,
} from '../clients/contracts.js';

import {
  type VerifierKeyEntry,
  compareVerifierKeys,
  operationVersionForKey,
} from './chunked-deploy.js';
import {
  MAINTENANCE_THRESHOLD,
  assertCommitteeShape,
  formatSignature,
  formatVerifyingKey,
  parseSignature,
  parseVerifyingKey,
} from './maintenance-committee.js';

const MAINTENANCE_UPDATE_FORMAT = 'hyperlane-midnight-maintenance-update/1';
const MAINTENANCE_SIGNATURES_FORMAT =
  'hyperlane-midnight-maintenance-signatures/1';

type OperationVersion = 'v3' | 'v4';

export type MaintenanceChange =
  | { kind: 'replace-committee'; committee: string[]; threshold: number }
  | { kind: 'remove-verifier-key'; circuit: string; version: OperationVersion }
  | {
      kind: 'insert-verifier-key';
      circuit: string;
      version: OperationVersion;
      key: string;
    };

export interface MaintenanceStep {
  counter: string;
  changes: MaintenanceChange[];
  dataToSign: string;
}

export interface MaintenanceUpdateFile {
  format: typeof MAINTENANCE_UPDATE_FORMAT;
  contract: MidnightContractName;
  address: string;
  // The authority the updates were built against, as the chain held it.
  committee: string[];
  threshold: number;
  // Applied in order, each at the counter the one before leaves.
  updates: MaintenanceStep[];
}

export interface MaintenanceSignatureFile {
  format: typeof MAINTENANCE_SIGNATURES_FORMAT;
  address: string;
  signer: string;
  signatures: { counter: string; signature: string }[];
}

export interface MaintenanceAuthority {
  committee: SignatureVerifyingKey[];
  threshold: number;
  counter: bigint;
}

export function normalizeContractAddress(address: string): string {
  const bare = (
    address.startsWith('0x') ? address.slice(2) : address
  ).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(bare)) {
    throw new Error(`'${address}' is not a Midnight contract address`);
  }
  return bare;
}

function toLedgerChange(
  change: MaintenanceChange,
  counter: bigint,
): ledger.SingleUpdate {
  switch (change.kind) {
    case 'replace-committee': {
      const committee = change.committee.map((key) =>
        parseVerifyingKey(key, 'the new committee'),
      );
      assertCommitteeShape(committee, change.threshold, 'the new committee');
      // The ledger wants the new authority one counter past the update's.
      return new ledger.ReplaceAuthority(
        new ledger.ContractMaintenanceAuthority(
          committee,
          change.threshold,
          counter + 1n,
        ),
      );
    }
    case 'remove-verifier-key':
      return new ledger.VerifierKeyRemove(
        change.circuit,
        new ledger.ContractOperationVersion(change.version),
      );
    case 'insert-verifier-key':
      return new ledger.VerifierKeyInsert(
        change.circuit,
        new ledger.ContractOperationVersionedVerifierKey(
          change.version,
          Buffer.from(change.key, 'hex'),
        ),
      );
  }
}

function toLedgerUpdate(
  address: string,
  step: Pick<MaintenanceStep, 'counter' | 'changes'>,
): ledger.MaintenanceUpdate {
  const counter = BigInt(step.counter);
  return new ledger.MaintenanceUpdate(
    address,
    step.changes.map((change) => toLedgerChange(change, counter)),
    counter,
  );
}

function dataToSignHex(
  address: string,
  step: Pick<MaintenanceStep, 'counter' | 'changes'>,
): string {
  return Buffer.from(toLedgerUpdate(address, step).dataToSign).toString('hex');
}

// Every update is checked against the committee the file names, so one that
// replaces it has to be the last.
function assertReplacementLast(batches: readonly MaintenanceChange[][]): void {
  if (batches.length === 0 || batches.some((changes) => changes.length === 0)) {
    throw new Error('a maintenance update needs at least one change');
  }
  batches.slice(0, -1).forEach((changes) => {
    if (changes.some((change) => change.kind === 'replace-committee')) {
      throw new Error(
        'a committee replacement has to be in the last update: the ones ' +
          "after it would need the new committee's signatures",
      );
    }
  });
}

export function buildMaintenanceUpdate(req: {
  contract: MidnightContractName;
  address: string;
  authority: MaintenanceAuthority;
  batches: MaintenanceChange[][];
}): MaintenanceUpdateFile {
  const address = normalizeContractAddress(req.address);
  assertReplacementLast(req.batches);
  return {
    format: MAINTENANCE_UPDATE_FORMAT,
    contract: req.contract,
    address,
    committee: req.authority.committee.map(formatVerifyingKey),
    threshold: req.authority.threshold,
    updates: req.batches.map((changes, i) => {
      const counter = (req.authority.counter + BigInt(i)).toString();
      return {
        counter,
        changes,
        dataToSign: dataToSignHex(address, { counter, changes }),
      };
    }),
  };
}

function parseJson(raw: string, file: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not a ${what} file (not JSON)`);
  }
}

/** A replacement committee of the deploy's shape: no key alone, none to spare. */
export function committeeChange(
  committee: readonly SignatureVerifyingKey[],
): MaintenanceChange {
  return {
    kind: 'replace-committee',
    committee: committee.map(formatVerifyingKey),
    threshold: MAINTENANCE_THRESHOLD,
  };
}

function parseChange(value: unknown, file: string): MaintenanceChange {
  const change = (value ?? {}) as Record<string, unknown>;
  const circuitOk =
    typeof change.circuit === 'string' && change.circuit.length > 0;
  const versionOk = change.version === 'v3' || change.version === 'v4';
  switch (change.kind) {
    case 'replace-committee':
      if (
        Array.isArray(change.committee) &&
        change.committee.every((key) => typeof key === 'string')
      ) {
        const committee = change.committee.map((key) =>
          parseVerifyingKey(key, file),
        );
        assertCommitteeShape(committee, change.threshold as number, file);
        return committeeChange(committee);
      }
      break;
    case 'remove-verifier-key':
      if (circuitOk && versionOk) {
        return {
          kind: change.kind,
          circuit: change.circuit as string,
          version: change.version as OperationVersion,
        };
      }
      break;
    case 'insert-verifier-key':
      if (
        circuitOk &&
        versionOk &&
        typeof change.key === 'string' &&
        /^([0-9a-f]{2})+$/.test(change.key)
      ) {
        return {
          kind: change.kind,
          circuit: change.circuit as string,
          version: change.version as OperationVersion,
          key: change.key,
        };
      }
      break;
  }
  throw new Error(
    `${file}: unknown or malformed change ${JSON.stringify(value)}`,
  );
}

/**
 * A maintenance update file as built, checked. The data each update is
 * signed over is computed again here from the address, the changes and the
 * counter, and refused when it differs from the file's.
 */
export function parseMaintenanceUpdate(
  raw: string,
  file: string,
): MaintenanceUpdateFile {
  const parsed = (parseJson(raw, file, 'maintenance update') ?? {}) as Record<
    string,
    unknown
  >;
  if (parsed.format !== MAINTENANCE_UPDATE_FORMAT) {
    throw new Error(
      `${file} is not a maintenance update file (format is not ${MAINTENANCE_UPDATE_FORMAT})`,
    );
  }
  if (!MIDNIGHT_CONTRACTS.includes(parsed.contract as MidnightContractName)) {
    throw new Error(`${file}: unknown contract ${String(parsed.contract)}`);
  }
  const address = normalizeContractAddress(String(parsed.address));
  if (
    !Array.isArray(parsed.committee) ||
    !parsed.committee.every((key) => typeof key === 'string')
  ) {
    throw new Error(`${file}: the committee is not a list of keys`);
  }
  const committee = parsed.committee.map((key) =>
    formatVerifyingKey(parseVerifyingKey(key, file)),
  );
  if (new Set(committee).size !== committee.length) {
    throw new Error(`${file}: the committee lists a key twice`);
  }
  const threshold = parsed.threshold;
  if (!Number.isInteger(threshold) || (threshold as number) < 1) {
    throw new Error(`${file}: the threshold is not a positive whole number`);
  }
  if (!Array.isArray(parsed.updates) || parsed.updates.length === 0) {
    throw new Error(`${file} holds no update`);
  }
  const updates = (parsed.updates as Record<string, unknown>[]).map(
    (step, i): MaintenanceStep => {
      if (typeof step?.counter !== 'string' || !/^\d+$/.test(step.counter)) {
        throw new Error(`${file}: update ${i + 1} has no counter`);
      }
      if (!Array.isArray(step.changes)) {
        throw new Error(`${file}: update ${i + 1} has no changes`);
      }
      return {
        counter: step.counter,
        changes: step.changes.map((change) => parseChange(change, file)),
        dataToSign: String(step.dataToSign),
      };
    },
  );
  updates.forEach((step, i) => {
    if (i > 0 && BigInt(step.counter) !== BigInt(updates[i - 1].counter) + 1n) {
      throw new Error(
        `${file}: the counters are not consecutive at update ${i + 1}`,
      );
    }
    if (dataToSignHex(address, step) !== step.dataToSign) {
      throw new Error(
        `${file}: the update at counter ${step.counter} does not match the ` +
          'data it says to sign, so the file was changed after it was built',
      );
    }
  });
  assertReplacementLast(updates.map((step) => step.changes));
  return {
    format: MAINTENANCE_UPDATE_FORMAT,
    contract: parsed.contract as MidnightContractName,
    address,
    committee,
    threshold: threshold as number,
    updates,
  };
}

/** One line per change, for whoever is about to sign or submit the file. */
export function describeMaintenanceUpdate(
  update: MaintenanceUpdateFile,
): string[] {
  const lines = [
    `${update.contract} at ${update.address}`,
    `built against a committee of ${update.committee.length}, ${update.threshold} to sign:`,
    ...update.committee.map((key, i) => `  ${i}: ${key}`),
  ];
  for (const step of update.updates) {
    lines.push(`update at counter ${step.counter}:`);
    for (const change of step.changes) {
      switch (change.kind) {
        case 'replace-committee':
          lines.push(
            `  replace the committee with ${change.committee.length} keys, ${change.threshold} to sign:`,
            ...change.committee.map((key, i) => `    ${i}: ${key}`),
          );
          break;
        case 'remove-verifier-key':
          lines.push(
            `  remove the ${change.version} verifier key of ${change.circuit}`,
          );
          break;
        case 'insert-verifier-key':
          lines.push(
            `  insert a ${change.version} verifier key for ${change.circuit} ` +
              `(sha256 ${crypto.createHash('sha256').update(Buffer.from(change.key, 'hex')).digest('hex')})`,
          );
          break;
      }
    }
  }
  return lines;
}

// The keys a committee replacement brings in. The ledger checks only that a
// key decodes, so each signs the update to show its holder has it.
function incomingKeys(changes: readonly MaintenanceChange[]): string[] {
  return changes.flatMap((change) =>
    change.kind === 'replace-committee' ? change.committee : [],
  );
}

/**
 * One holder's signatures on every update of the file. The key has to be in
 * the committee the file was built against, whose signatures the chain
 * checks, or in the committee the file brings in, whose signatures show the
 * new keys are held and are never sent.
 */
export function signMaintenanceUpdate(
  update: MaintenanceUpdateFile,
  key: SigningKey,
): MaintenanceSignatureFile {
  const signer = formatVerifyingKey(ledger.signatureVerifyingKey(key));
  if (
    !update.committee.includes(signer) &&
    !incomingKeys(update.updates.flatMap((step) => step.changes)).includes(
      signer,
    )
  ) {
    throw new Error(
      `the key ${signer} is not in the committee this update was built ` +
        `against (${update.committee.join(', ')}) and the update does not ` +
        'bring it in, so its signature counts for nothing',
    );
  }
  return {
    format: MAINTENANCE_SIGNATURES_FORMAT,
    address: update.address,
    signer,
    signatures: update.updates.map((step) => ({
      counter: step.counter,
      signature: formatSignature(
        ledger.signData(key, toLedgerUpdate(update.address, step).dataToSign),
      ),
    })),
  };
}

export function parseMaintenanceSignatures(
  raw: string,
  file: string,
): MaintenanceSignatureFile {
  const parsed = (parseJson(raw, file, 'maintenance signature') ??
    {}) as Record<string, unknown>;
  if (parsed.format !== MAINTENANCE_SIGNATURES_FORMAT) {
    throw new Error(
      `${file} is not a maintenance signature file (format is not ${MAINTENANCE_SIGNATURES_FORMAT})`,
    );
  }
  if (!Array.isArray(parsed.signatures)) {
    throw new Error(`${file} holds no signatures`);
  }
  return {
    format: MAINTENANCE_SIGNATURES_FORMAT,
    address: normalizeContractAddress(String(parsed.address)),
    signer: formatVerifyingKey(parseVerifyingKey(String(parsed.signer), file)),
    signatures: (parsed.signatures as Record<string, unknown>[]).map(
      (entry) => {
        if (
          typeof entry?.counter !== 'string' ||
          typeof entry.signature !== 'string'
        ) {
          throw new Error(`${file}: malformed signature entry`);
        }
        return {
          counter: entry.counter,
          signature: formatSignature(parseSignature(entry.signature, file)),
        };
      },
    ),
  };
}

function verifies(
  signer: string,
  data: Uint8Array,
  signature: string,
): boolean {
  try {
    return ledger.verifySignature(
      parseVerifyingKey(signer),
      data,
      parseSignature(signature, signer),
    );
  } catch {
    return false;
  }
}

/**
 * The file's updates with the holders' signatures in, each checked against
 * the data it signs and placed at its signer's committee index in ascending
 * order. Refuses an update with fewer good signatures than the threshold, or
 * one that replaces the committee without a good signature from every key it
 * brings in. Those signatures are left out: the chain counts only the
 * current committee's.
 */
export function signedMaintenanceUpdates(
  update: MaintenanceUpdateFile,
  signatureFiles: readonly MaintenanceSignatureFile[],
): ledger.MaintenanceUpdate[] {
  const incoming = incomingKeys(update.updates.flatMap((step) => step.changes));
  const bySigner = new Map<string, MaintenanceSignatureFile>();
  for (const file of signatureFiles) {
    if (file.address !== update.address) {
      throw new Error(
        `the signatures of ${file.signer} are for ${file.address}, not ${update.address}`,
      );
    }
    if (
      !update.committee.includes(file.signer) &&
      !incoming.includes(file.signer)
    ) {
      throw new Error(
        `${file.signer} is not in the committee the update was built ` +
          'against and the update does not bring it in',
      );
    }
    if (bySigner.has(file.signer)) {
      throw new Error(`two signature files come from ${file.signer}`);
    }
    bySigner.set(file.signer, file);
  }
  return update.updates.map((step) => {
    const unsigned = toLedgerUpdate(update.address, step);
    const data = unsigned.dataToSign;
    const good: { index: number; signature: string }[] = [];
    const signers = new Set<string>();
    for (const [signer, file] of bySigner) {
      const entry = file.signatures.find((e) => e.counter === step.counter);
      if (!entry) continue;
      if (!verifies(signer, data, entry.signature)) {
        throw new Error(
          `the signature of ${signer} on the update at counter ${step.counter} ` +
            'does not verify: it was made over another update',
        );
      }
      signers.add(signer);
      const index = update.committee.indexOf(signer);
      if (index >= 0) good.push({ index, signature: entry.signature });
    }
    if (good.length < update.threshold) {
      throw new Error(
        `the update at counter ${step.counter} has ${good.length} good ` +
          `signature(s) and the committee needs ${update.threshold}`,
      );
    }
    const missing = incomingKeys(step.changes).filter(
      (key) => !signers.has(key),
    );
    if (missing.length > 0) {
      throw new Error(
        `the update at counter ${step.counter} has no signature from ` +
          `${missing.join(', ')}, which it brings into the committee: each ` +
          'new key signs the update, to show its holder has it',
      );
    }
    return good
      .sort((a, b) => a.index - b.index)
      .reduce(
        (signed, { index, signature }) =>
          signed.addSignature(
            BigInt(index),
            parseSignature(signature, update.committee[index]),
          ),
        unsigned,
      );
  });
}

/**
 * The changes that give a contract the verifier keys of a compiled build: a
 * circuit whose key differs loses it and gets the build's in the same update,
 * and the updates stay under `budgetBytes` of inserted keys each.
 */
export function verifierKeyChanges(
  build: readonly VerifierKeyEntry[],
  onChain: ReadonlyMap<string, Uint8Array>,
  budgetBytes: number,
): MaintenanceChange[][] {
  const drift = compareVerifierKeys(build, onChain);
  const local = new Map(build.map((entry) => [entry.circuitId, entry.key]));
  const removal = (circuit: string): MaintenanceChange => ({
    kind: 'remove-verifier-key',
    circuit,
    version: operationVersionForKey(onChain.get(circuit)!),
  });
  const insertion = (circuit: string): MaintenanceChange => ({
    kind: 'insert-verifier-key',
    circuit,
    version: operationVersionForKey(local.get(circuit)!),
    key: Buffer.from(local.get(circuit)!).toString('hex'),
  });
  const items = [
    ...drift.extra.map((c) => ({ changes: [removal(c)], bytes: 0 })),
    ...drift.wrong.map((c) => ({
      changes: [removal(c), insertion(c)],
      bytes: local.get(c)!.length,
    })),
    ...drift.missing.map((c) => ({
      changes: [insertion(c)],
      bytes: local.get(c)!.length,
    })),
  ];
  const batches: MaintenanceChange[][] = [];
  let current: MaintenanceChange[] = [];
  let used = 0;
  for (const item of items) {
    if (item.bytes > budgetBytes) {
      throw new Error(
        `one verifier key is ${item.bytes} bytes, over the ${budgetBytes} bytes one update may carry`,
      );
    }
    if (current.length > 0 && used + item.bytes > budgetBytes) {
      batches.push(current);
      current = [];
      used = 0;
    }
    current.push(...item.changes);
    used += item.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * What differs between the chain and the state the file's updates leave, once
 * all of them have landed. Empty when the chain holds exactly that.
 */
export function maintenanceUpdateProblems(
  update: MaintenanceUpdateFile,
  after: {
    authority: MaintenanceAuthority;
    verifierKeys: ReadonlyMap<string, Uint8Array>;
  },
): string[] {
  const problems: string[] = [];
  const counter =
    BigInt(update.updates[0].counter) + BigInt(update.updates.length);
  if (after.authority.counter !== counter) {
    problems.push(
      `the authority's counter is ${after.authority.counter}, expected ${counter}`,
    );
  }
  let committee: string[] = update.committee;
  let threshold = update.threshold;
  const keys = new Map<string, string | null>();
  for (const change of update.updates.flatMap((step) => step.changes)) {
    if (change.kind === 'replace-committee') {
      committee = change.committee;
      threshold = change.threshold;
    } else if (change.kind === 'remove-verifier-key') {
      keys.set(change.circuit, null);
    } else {
      keys.set(change.circuit, change.key);
    }
  }
  const onChainCommittee = after.authority.committee.map(formatVerifyingKey);
  if (
    onChainCommittee.join(',') !== committee.join(',') ||
    after.authority.threshold !== threshold
  ) {
    problems.push(
      `the committee is ${after.authority.threshold} of [${onChainCommittee.join(', ')}], ` +
        `expected ${threshold} of [${committee.join(', ')}]`,
    );
  }
  for (const [circuit, key] of keys) {
    const onChain = after.verifierKeys.get(circuit);
    if (key === null && onChain) {
      problems.push(`${circuit} still has a verifier key`);
    } else if (
      key !== null &&
      (!onChain || !verifierKeysEqual(Buffer.from(key, 'hex'), onChain))
    ) {
      problems.push(`${circuit} does not have the inserted verifier key`);
    }
  }
  return problems;
}
