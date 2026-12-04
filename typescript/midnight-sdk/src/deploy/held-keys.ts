/**
 * Moving a deployment's keys from the deploy host to the people who hold
 * them: each maintenance committee member keeps a key on their own machine,
 * and the owner a secret on theirs. The deploy host keeps neither once the
 * committee is replaced and ownership transferred.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as ledger from '@midnightntwrk/ledger-v9';
import type {
  SignatureVerifyingKey,
  SigningKey,
} from '@midnightntwrk/ledger-v9';

import {
  MIDNIGHT_CONTRACTS,
  type MidnightContractName,
  ownerIdOf,
} from '../clients/contracts.js';
import type { MidnightProvider } from '../clients/provider.js';
import type { MidnightSigner } from '../clients/signer.js';
import { bytesToHex, hexToBytes } from '../utils/conversion.js';
import type { MidnightTxReceipt } from '../utils/types.js';

import {
  DEFAULT_CHUNK_BUDGET_BYTES,
  readVerifierKeys,
} from './chunked-deploy.js';
import {
  assertNoKeyKept,
  formatVerifyingKey,
  parseSigningKey,
  parseVerifyingKey,
} from './maintenance-committee.js';
import {
  type MaintenanceAuthority,
  type MaintenanceSignatureFile,
  type MaintenanceUpdateFile,
  buildMaintenanceUpdate,
  committeeChange,
  maintenanceUpdateProblems,
  signMaintenanceUpdate,
  signedMaintenanceUpdates,
  verifierKeyChanges,
} from './maintenance-update.js';
import { OwnerStateStore } from './owner-state.js';
import { coinPublicKeyFromSeed } from './wallet.js';

/**
 * A new committee key in a file only its owner can read, never over an
 * existing one. Returns the verifying key, the one part to share.
 */
export function makeMaintenanceKey(file: string): string {
  if (fs.existsSync(file)) {
    throw new Error(`${file} exists; a key file is never overwritten`);
  }
  const key = ledger.sampleSigningKey();
  fs.mkdirSync(path.dirname(path.resolve(file)), {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(file, JSON.stringify(key) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  return formatVerifyingKey(ledger.signatureVerifyingKey(key));
}

export function readMaintenanceKey(file: string): SigningKey {
  if ((fs.statSync(file).mode & 0o077) !== 0) {
    throw new Error(
      `${file} is readable by other users. Check who could have read it, ` +
        'then chmod 600 it.',
    );
  }
  return parseSigningKey(fs.readFileSync(file, 'utf-8'), file);
}

function seedOf(seedHex: string): string {
  const seed = seedHex.startsWith('0x') ? seedHex.slice(2) : seedHex;
  if (!/^[0-9a-fA-F]{64}$/.test(seed)) {
    throw new Error(
      'the Midnight key must be a hex-encoded 32-byte wallet seed (64 hex chars)',
    );
  }
  return seed;
}

/**
 * A new owner secret for every contract, saved in the state folder the owner
 * commands read, with the owner id each contract is to be transferred to.
 * The id's other part, this wallet's coin public key, is public, so whoever
 * holds the folder's owner-state.json is the owner afterwards.
 */
export async function makeOwnerSecrets(
  stateDir: string,
  seedHex: string,
): Promise<{
  coinPublicKey: string;
  ownerIds: Record<MidnightContractName, string>;
}> {
  const coinPublicKey = coinPublicKeyFromSeed(seedOf(seedHex));
  const nonces = Object.fromEntries(
    MIDNIGHT_CONTRACTS.map((contract) => [
      contract,
      new Uint8Array(crypto.randomBytes(32)),
    ]),
  ) as Record<MidnightContractName, Uint8Array>;
  const ownerIds = {} as Record<MidnightContractName, string>;
  for (const contract of MIDNIGHT_CONTRACTS) {
    ownerIds[contract] = bytesToHex(
      await ownerIdOf(contract, {
        coinPublicKey: hexToBytes(coinPublicKey),
        secretNonce: nonces[contract],
      }),
    );
  }
  new OwnerStateStore(stateDir).saveOwnerSecrets(nonces);
  return { coinPublicKey, ownerIds };
}

/** A 32-byte owner id in hex. Zero is refused: the contract refuses it too. */
export function parseOwnerId(raw: string): Uint8Array {
  const hex = raw.startsWith('0x') ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`'${raw}' is not an owner id: expected 32 bytes of hex`);
  }
  const id = hexToBytes(hex);
  if (id.every((b) => b === 0)) {
    throw new Error('the owner id is zero, which nobody can act as');
  }
  return id;
}

/** An update that replaces a contract's committee, threshold two. */
export async function committeeUpdate(
  provider: MidnightProvider,
  contract: MidnightContractName,
  address: string,
  committee: readonly SignatureVerifyingKey[],
): Promise<MaintenanceUpdateFile> {
  return buildMaintenanceUpdate({
    contract,
    address,
    authority: await provider.getMaintenanceAuthority(address),
    batches: [[committeeChange(committee)]],
  });
}

/**
 * Updates that give a contract the verifier keys of the compiled tree at
 * `compiledDir` (a `contracts/src/managed`), or null when it has them all.
 */
export async function verifierKeyUpdate(
  provider: MidnightProvider,
  contract: MidnightContractName,
  address: string,
  compiledDir: string,
): Promise<MaintenanceUpdateFile | null> {
  const batches = verifierKeyChanges(
    readVerifierKeys(path.join(compiledDir, contract)),
    await provider.getVerifierKeys(address),
    DEFAULT_CHUNK_BUDGET_BYTES,
  );
  if (batches.length === 0) return null;
  return buildMaintenanceUpdate({
    contract,
    address,
    authority: await provider.getMaintenanceAuthority(address),
    batches,
  });
}

/**
 * The committee keys a deploy saved in the state folder, in committee order.
 * A key the committee on chain does not have is left out.
 */
function heldCommitteeKeys(
  stored: readonly unknown[],
  committee: readonly SignatureVerifyingKey[],
): SigningKey[] {
  const onChain = committee.map(formatVerifyingKey);
  return stored
    .map((key) =>
      parseSigningKey(
        JSON.stringify(key),
        'a maintenance key in owner-state.json',
      ),
    )
    .map((key) => ({
      key,
      index: onChain.indexOf(
        formatVerifyingKey(ledger.signatureVerifyingKey(key)),
      ),
    }))
    .filter(({ index }) => index >= 0)
    .sort((a, b) => a.index - b.index)
    .map(({ key }) => key);
}

/**
 * The hand-over of a committee whose keys this state folder holds to keys
 * held elsewhere: an update `committeeUpdate` built, with the signature of
 * every key it brings in. Signed here with as many held keys as the
 * threshold needs, and checked in full, so nothing is asked or sent until
 * every new key has shown it is held.
 */
export async function prepareCommitteeHandover(
  signer: MidnightSigner,
  update: MaintenanceUpdateFile,
  incoming: readonly MaintenanceSignatureFile[],
): Promise<{
  update: MaintenanceUpdateFile;
  signatures: MaintenanceSignatureFile[];
}> {
  const [change, ...others] = update.updates.flatMap((step) => step.changes);
  if (
    update.updates.length !== 1 ||
    others.length > 0 ||
    change?.kind !== 'replace-committee'
  ) {
    throw new Error(
      `the update of ${update.contract} does something other than replace ` +
        'its committee, so it is not a hand-over',
    );
  }
  const current = await signer.getMaintenanceAuthority(update.address);
  const held = heldCommitteeKeys(
    signer.ownerStore.getMaintenanceSigningKeys(update.address),
    current.committee,
  );
  if (held.length < current.threshold) {
    throw new Error(
      `this state folder holds ${held.length} of the keys of ${update.contract}'s ` +
        `committee and ${current.threshold} have to sign. Have the holders ` +
        'sign a maintenance update instead.',
    );
  }
  assertNoKeyKept(
    change.committee.map((key) => parseVerifyingKey(key, 'the new committee')),
    current.committee,
  );
  const signatures = [
    ...held
      .slice(0, current.threshold)
      .map((key) => signMaintenanceUpdate(update, key)),
    ...incoming,
  ];
  await readyMaintenance(signer, update, signatures);
  return { update, signatures };
}

/**
 * The file's updates signed, once the chain still holds the authority they
 * were built against: a committee or counter that moved since makes the
 * chain refuse them, so they are not sent.
 */
export async function readyMaintenance(
  provider: MidnightProvider,
  update: MaintenanceUpdateFile,
  signatures: readonly MaintenanceSignatureFile[],
): Promise<ledger.MaintenanceUpdate[]> {
  const current = await provider.getMaintenanceAuthority(update.address);
  const onChain = current.committee.map(formatVerifyingKey);
  if (
    onChain.join(',') !== update.committee.join(',') ||
    current.threshold !== update.threshold
  ) {
    throw new Error(
      `${update.contract}'s committee is now ${current.threshold} of ` +
        `[${onChain.join(', ')}], not the one the update was built against. Build it again.`,
    );
  }
  if (current.counter !== BigInt(update.updates[0].counter)) {
    throw new Error(
      `${update.contract}'s maintenance counter is ${current.counter} and the ` +
        `update starts at ${update.updates[0].counter}: another update landed ` +
        'since it was built. Build it again.',
    );
  }
  return signedMaintenanceUpdates(update, signatures);
}

/**
 * Sends the signed updates in order and reads the contract back. Throws when
 * the chain does not hold what the updates leave.
 */
export async function sendMaintenance(
  signer: MidnightSigner,
  update: MaintenanceUpdateFile,
  signed: readonly ledger.MaintenanceUpdate[],
  log: (message: string) => void,
): Promise<MaintenanceAuthority> {
  for (const [i, one] of signed.entries()) {
    const { txId } = await signer.submitMaintenanceUpdate(
      update.contract,
      update.address,
      one,
    );
    log(
      `update ${i + 1}/${signed.length} (counter ${update.updates[i].counter}) landed in tx ${txId}`,
    );
  }
  const after = {
    authority: await signer.getMaintenanceAuthority(update.address),
    verifierKeys: await signer.getVerifierKeys(update.address),
  };
  const problems = maintenanceUpdateProblems(update, after);
  if (problems.length > 0) {
    throw new Error(
      `${update.contract} at ${update.address} is not what the update leaves: ${problems.join('; ')}`,
    );
  }
  return after.authority;
}

/**
 * Sends a prepared hand-over. The keys this folder held sign for nothing
 * afterwards, so they are dropped from it.
 */
export async function sendCommitteeHandover(
  signer: MidnightSigner,
  prepared: {
    update: MaintenanceUpdateFile;
    signatures: MaintenanceSignatureFile[];
  },
  log: (message: string) => void,
): Promise<MaintenanceAuthority> {
  const signed = await readyMaintenance(
    signer,
    prepared.update,
    prepared.signatures,
  );
  const authority = await sendMaintenance(signer, prepared.update, signed, log);
  signer.ownerStore.saveMaintenanceSigningKeys(prepared.update.address, []);
  return authority;
}

/**
 * Checks before a transfer: this wallet and state folder are the owner, and
 * the new owner id is another one. Returns this folder's own owner id.
 */
export async function prepareOwnershipTransfer(
  signer: MidnightSigner,
  contract: MidnightContractName,
  address: string,
  newOwnerId: Uint8Array,
): Promise<{ ownerId: string; commitment: string }> {
  const owner = await signer.ownerIdentity(contract);
  if (!owner) {
    throw new Error(`the state folder holds no owner secret for ${contract}`);
  }
  const ownerId = await ownerIdOf(contract, owner);
  if (Buffer.from(ownerId).equals(Buffer.from(newOwnerId))) {
    throw new Error(
      `${bytesToHex(newOwnerId)} is the owner id this wallet and state ` +
        `folder already act as on ${contract}`,
    );
  }
  if (!(await signer.isOwner(contract, address, owner))) {
    throw new Error(
      `this wallet and state folder are not the owner of ${contract} at ` +
        `${address}, so they cannot transfer it`,
    );
  }
  return {
    ownerId: bytesToHex(ownerId),
    commitment: await signer.getOwnerCommitment(contract, address),
  };
}

/**
 * Whether a wallet and state folder pass a contract's owner check now, so a
 * new owner can confirm a transfer without sending anything.
 */
export async function passesAsOwner(
  provider: MidnightProvider,
  contract: MidnightContractName,
  address: string,
  stateDir: string,
  seedHex: string,
): Promise<boolean> {
  const secretNonce = new OwnerStateStore(stateDir).getSecretNonce(contract);
  if (!secretNonce) {
    throw new Error(`${stateDir} holds no owner secret for ${contract}`);
  }
  return provider.isOwner(contract, address, {
    coinPublicKey: hexToBytes(coinPublicKeyFromSeed(seedOf(seedHex))),
    secretNonce,
  });
}

/** Sends the transfer, then checks this folder no longer passes as owner. */
export async function sendOwnershipTransfer(
  signer: MidnightSigner,
  contract: MidnightContractName,
  address: string,
  newOwnerId: Uint8Array,
): Promise<MidnightTxReceipt & { commitment: string }> {
  const before = await signer.getOwnerCommitment(contract, address);
  const receipt = await signer.transferOwnership(contract, address, newOwnerId);
  const commitment = await signer.getOwnerCommitment(contract, address);
  const owner = await signer.ownerIdentity(contract);
  if (
    commitment === before ||
    (owner && (await signer.isOwner(contract, address, owner)))
  ) {
    throw new Error(
      `the transfer of ${contract} landed in tx ${receipt.txId}, but this ` +
        'state folder still passes as its owner',
    );
  }
  return { ...receipt, commitment };
}
