/**
 * Per-contract owner state. ZOwnablePK binds the owner id to a `secretNonce` in
 * private state plus an immutable `instanceSalt`, both generated once per
 * contract and persisted so admin tooling keeps the same identity later. The
 * maintenance committee keys this host holds are persisted too: the committee
 * needs two signatures, so once fewer than two of its keys survive, no
 * verifier key can ever be added or replaced on that instance again.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { MidnightContractName } from '../clients/contracts.js';
import { bytesToHex, hexToBytes } from '../utils/conversion.js';

interface OwnerStateEntry {
  secretNonce: string;
  // Only a deploy has one: an owner secret made for a transfer has none.
  instanceSalt?: string;
}

interface OwnerStateFile {
  contracts: Partial<Record<MidnightContractName, OwnerStateEntry>>;
  // Keyed by contract address: the committee keys this host holds, each at
  // its committee index, as the JSON the SDK's SigningKey serializes to. A
  // deploy that handed maintenance to keys held elsewhere stores an empty
  // list; an entry written before committees holds one key, not a list.
  maintenanceSigningKeys: Record<string, unknown>;
}

/** The folder that holds a chain's owner secrets and private state here. */
export function midnightStateDir(chain: string): string {
  return (
    process.env.MIDNIGHT_STATE_DIR ??
    path.join(os.homedir(), '.hyperlane-midnight', chain)
  );
}

export interface OwnerState {
  secretNonce: Uint8Array;
  instanceSalt: Uint8Array;
}

export class OwnerStateStore {
  private readonly file: string;

  constructor(readonly stateDir: string) {
    this.file = path.join(stateDir, 'owner-state.json');
  }

  privateStateStorePath(): string {
    return path.join(this.stateDir, 'private-state');
  }

  private load(): OwnerStateFile {
    if (!fs.existsSync(this.file)) {
      return { contracts: {}, maintenanceSigningKeys: {} };
    }
    const parsed = JSON.parse(
      fs.readFileSync(this.file, 'utf-8'),
    ) as Partial<OwnerStateFile>;
    return {
      contracts: parsed.contracts ?? {},
      maintenanceSigningKeys: parsed.maintenanceSigningKeys ?? {},
    };
  }

  // The file holds every contract's owner secret and maintenance key, so only
  // its owner may read it. A new file replaces it by a rename, so a save that
  // fails part way leaves the old one whole.
  private save(state: OwnerStateFile): void {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.tmp`;
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temp, this.file);
  }

  // A deploy adds its secrets to the file, so it stops while the file is
  // readable by others: whoever could read it may already hold the secrets.
  assertPrivate(): void {
    if (!fs.existsSync(this.file)) return;
    if ((fs.statSync(this.file).mode & 0o077) !== 0) {
      throw new Error(
        `${this.file} is readable by other users. It holds each contract's ` +
          'owner secret and maintenance key: check who could have read it, ' +
          'then chmod 600 it and deploy again.',
      );
    }
  }

  getOrCreate(contract: MidnightContractName): OwnerState {
    const all = this.load();
    const existing = all.contracts[contract];
    if (existing) {
      if (!existing.instanceSalt) {
        throw new Error(
          `${this.file} holds an owner secret made for a transfer of ` +
            `${contract}, not by a deploy. Deploy with another MIDNIGHT_STATE_DIR.`,
        );
      }
      return {
        secretNonce: hexToBytes(existing.secretNonce),
        instanceSalt: hexToBytes(existing.instanceSalt),
      };
    }
    const fresh: OwnerState = {
      secretNonce: new Uint8Array(crypto.randomBytes(32)),
      instanceSalt: new Uint8Array(crypto.randomBytes(32)),
    };
    all.contracts[contract] = {
      secretNonce: bytesToHex(fresh.secretNonce),
      instanceSalt: bytesToHex(fresh.instanceSalt),
    };
    this.save(all);
    return fresh;
  }

  getSecretNonce(contract: MidnightContractName): Uint8Array | null {
    const entry = this.load().contracts[contract];
    return entry ? hexToBytes(entry.secretNonce) : null;
  }

  /**
   * Owner secrets for ownership to be moved to. The folder must not hold
   * owner state yet: a secret is never overwritten.
   */
  saveOwnerSecrets(
    nonces: Partial<Record<MidnightContractName, Uint8Array>>,
  ): void {
    if (fs.existsSync(this.file)) {
      throw new Error(
        `${this.file} exists; owner secrets go into a folder that holds none yet`,
      );
    }
    const state: OwnerStateFile = { contracts: {}, maintenanceSigningKeys: {} };
    for (const [contract, nonce] of Object.entries(nonces)) {
      state.contracts[contract as MidnightContractName] = {
        secretNonce: bytesToHex(nonce),
      };
    }
    this.save(state);
  }

  saveMaintenanceSigningKeys(
    contractAddress: string,
    signingKeys: unknown[],
  ): void {
    const all = this.load();
    all.maintenanceSigningKeys[contractAddress] = signingKeys;
    this.save(all);
  }

  // The committee keys this host holds, in committee order.
  getMaintenanceSigningKeys(contractAddress: string): unknown[] {
    const stored = this.load().maintenanceSigningKeys[contractAddress];
    if (stored == null) return [];
    return Array.isArray(stored) ? stored : [stored];
  }
}

export type ComputeOwnerId = (pk: PkEither, nonce: Uint8Array) => Uint8Array;

export interface PkEither {
  is_left: boolean;
  left: { bytes: Uint8Array };
  right: { bytes: Uint8Array };
}

export function userPkEither(coinPkBytes: Uint8Array): PkEither {
  return {
    is_left: true,
    left: { bytes: coinPkBytes },
    right: { bytes: new Uint8Array(32) },
  };
}

export function decodeCoinPublicKey(hex: string): Uint8Array {
  const bytes = hexToBytes(hex);
  if (bytes.length !== 32) {
    throw new Error(
      `coinPublicKey hex must decode to 32 bytes, got ${bytes.length}: ${hex}`,
    );
  }
  return bytes;
}
