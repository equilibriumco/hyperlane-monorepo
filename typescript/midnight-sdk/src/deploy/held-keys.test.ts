import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as ledger from '@midnightntwrk/ledger-v9';

import { ownerIdOf, passesOwnerCheck } from '../clients/contracts.js';
import type { MidnightProvider } from '../clients/provider.js';
import type { MidnightSigner } from '../clients/signer.js';
import { rejectionOf } from '../testing/assertions.js';
import {
  SIMULATED_OWNER,
  type SimulatedContract,
} from '../testing/simulated-contract.js';
import { deployIgp } from '../testing/simulated-igp.js';
import { bytesToHex, hexToBytes } from '../utils/conversion.js';

import {
  committeeUpdate,
  makeMaintenanceKey,
  makeOwnerSecrets,
  parseOwnerId,
  passesAsOwner,
  prepareCommitteeHandover,
  prepareOwnershipTransfer,
  readMaintenanceKey,
  readyMaintenance,
  sendCommitteeHandover,
  sendOwnershipTransfer,
} from './held-keys.js';
import { formatVerifyingKey } from './maintenance-committee.js';
import {
  type MaintenanceAuthority,
  buildMaintenanceUpdate,
  committeeChange,
  signMaintenanceUpdate,
} from './maintenance-update.js';
import { OwnerStateStore } from './owner-state.js';
import { coinPublicKeyFromSeed } from './wallet.js';

const SEED = `${'00'.repeat(31)}01`;
const OTHER_SEED = `${'00'.repeat(31)}02`;
const ADDRESS = 'ef'.repeat(32);
const vk = (key: ledger.SigningKey) => ledger.signatureVerifyingKey(key);
const mode = (p: string) => fs.statSync(p).mode & 0o777;

let root: string;

function inTempDir(): void {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'held-keys-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
}

describe('maintenance key files', () => {
  inTempDir();

  it('saves a key only its owner can read and returns the verifying key to share', () => {
    const file = path.join(root, 'holder', 'key.json');
    const shared = makeMaintenanceKey(file);
    expect(mode(file)).to.equal(0o600);
    expect(mode(path.dirname(file))).to.equal(0o700);
    expect(formatVerifyingKey(vk(readMaintenanceKey(file)))).to.equal(shared);
    expect(shared).to.match(/^schnorr:[0-9a-f]+$/);
  });

  it('never overwrites a key file', () => {
    const file = path.join(root, 'key.json');
    makeMaintenanceKey(file);
    const before = fs.readFileSync(file, 'utf-8');
    expect(() => makeMaintenanceKey(file)).to.throw(/never overwritten/);
    expect(fs.readFileSync(file, 'utf-8')).to.equal(before);
  });

  it('refuses a key file others can read', () => {
    const file = path.join(root, 'key.json');
    makeMaintenanceKey(file);
    fs.chmodSync(file, 0o640);
    expect(() => readMaintenanceKey(file)).to.throw(/readable by other users/);
  });

  it('refuses a file that holds no key, without quoting it', () => {
    const file = path.join(root, 'key.json');
    fs.writeFileSync(file, '{"tag":"schnorr","value":"zz-not-hex"}', {
      mode: 0o600,
    });
    expect(() => readMaintenanceKey(file))
      .to.throw(/is not a maintenance key file/)
      .with.property('message')
      .that.does.not.include('zz-not-hex');
  });
});

describe('owner ids', () => {
  inTempDir();

  it('reads a 32-byte id and refuses zero and other lengths', () => {
    expect(bytesToHex(parseOwnerId('Ab'.repeat(32)))).to.equal(
      `0x${'ab'.repeat(32)}`,
    );
    expect(() => parseOwnerId('00'.repeat(32))).to.throw(/zero/);
    expect(() => parseOwnerId('ab'.repeat(31))).to.throw(/not an owner id/);
  });

  it("saves a secret per contract and prints the id of this wallet's key with it", async () => {
    const stateDir = path.join(root, 'owner');
    const { coinPublicKey, ownerIds } = await makeOwnerSecrets(stateDir, SEED);
    expect(coinPublicKey).to.equal(coinPublicKeyFromSeed(SEED));
    expect(mode(path.join(stateDir, 'owner-state.json'))).to.equal(0o600);
    const store = new OwnerStateStore(stateDir);
    for (const contract of ['night', 'igp', 'validator-announce'] as const) {
      expect(ownerIds[contract]).to.equal(
        bytesToHex(
          await ownerIdOf(contract, {
            coinPublicKey: hexToBytes(coinPublicKey),
            secretNonce: store.getSecretNonce(contract)!,
          }),
        ),
      );
    }
    expect(new Set(Object.values(ownerIds)).size).to.equal(3);
    expect(await rejectionOf(makeOwnerSecrets(stateDir, SEED))).to.match(
      /holds none yet/,
    );
  });

  it('passes the owner check once ownership moves to the printed id, and only with the coin public key it was made from', async () => {
    const igp = await deployIgp();
    const provider = {
      isOwner: async (
        contract: 'igp',
        address: string,
        owner: { coinPublicKey: Uint8Array; secretNonce: Uint8Array },
      ) =>
        passesOwnerCheck(
          contract,
          (await igp.requireContractState(address)).data,
          owner,
        ),
    } as unknown as MidnightProvider;
    const stateDir = path.join(root, 'owner');
    const { ownerIds } = await makeOwnerSecrets(stateDir, SEED);
    const holderPasses = (seed: string) =>
      passesAsOwner(provider, 'igp', igp.address, stateDir, seed);

    expect(await holderPasses(SEED)).to.equal(false);
    await igp.call('transferOwnership', [hexToBytes(ownerIds.igp)]);
    expect(await holderPasses(SEED)).to.equal(true);
    expect(await holderPasses(OTHER_SEED)).to.equal(false);
    expect(
      await provider.isOwner('igp', igp.address, SIMULATED_OWNER),
    ).to.equal(false);
  });
});

describe('committee hand-over', () => {
  inTempDir();

  const held = [0, 1, 2].map(() => ledger.sampleSigningKey());
  const next = [0, 1, 2].map(() => ledger.sampleSigningKey());
  const name = (key: ledger.SigningKey) => formatVerifyingKey(vk(key));

  function chain(stored: ledger.SigningKey[], applies = true) {
    const store = new OwnerStateStore(path.join(root, 'deployer'));
    store.saveMaintenanceSigningKeys(ADDRESS, stored);
    let authority: MaintenanceAuthority = {
      committee: held.map(vk),
      threshold: 2,
      counter: 3n,
    };
    const sent: ledger.MaintenanceUpdate[] = [];
    const signer = {
      ownerStore: store,
      getMaintenanceAuthority: async () => authority,
      getVerifierKeys: async () => new Map(),
      submitMaintenanceUpdate: async (
        _contract: string,
        _address: string,
        signed: ledger.MaintenanceUpdate,
      ) => {
        sent.push(signed);
        if (applies) {
          authority = { committee: next.map(vk), threshold: 2, counter: 4n };
        }
        return { txId: 'tx', blockHeight: 1 };
      },
    } as unknown as MidnightSigner;
    return {
      signer,
      store,
      sent,
      move: (to: MaintenanceAuthority) => (authority = to),
    };
  }

  // The hand-over update, and each new key's signature on it.
  async function handover(signer: MidnightSigner, committee = next) {
    const update = await committeeUpdate(
      signer,
      'night',
      `0x${ADDRESS}`,
      committee.map(vk),
    );
    return {
      update,
      proofs: committee.map((key) => signMaintenanceUpdate(update, key)),
    };
  }

  it('signs with the held keys in committee order once every new key has signed, then drops them once the chain holds the new committee', async () => {
    const { signer, store, sent } = chain([held[2], held[0], held[1]]);
    const { update, proofs } = await handover(signer);
    const prepared = await prepareCommitteeHandover(signer, update, proofs);
    expect(prepared.signatures.map((s) => s.signer)).to.deep.equal(
      [held[0], held[1], ...next].map(name),
    );
    const authority = await sendCommitteeHandover(signer, prepared, () => {});
    expect(sent).to.have.length(1);
    expect(sent[0].signatures.map(([index]) => index)).to.deep.equal([0n, 1n]);
    expect(authority.committee).to.deep.equal(next.map(vk));
    expect(store.getMaintenanceSigningKeys(ADDRESS)).to.deep.equal([]);
  });

  it("refuses a new key's missing or bad signature before anything is sent", async () => {
    const { signer, store, sent } = chain(held);
    const { update, proofs } = await handover(signer);
    expect(
      await rejectionOf(
        prepareCommitteeHandover(signer, update, proofs.slice(0, 2)),
      ),
    ).to.include(
      `has no signature from ${name(next[2])}, which it brings into the committee`,
    );
    const { update: other } = await handover(signer, [
      next[2],
      next[0],
      next[1],
    ]);
    expect(
      await rejectionOf(
        prepareCommitteeHandover(signer, update, [
          ...proofs.slice(0, 2),
          signMaintenanceUpdate(other, next[2]),
        ]),
      ),
    ).to.include(
      `the signature of ${name(next[2])} on the update at counter 3 does not verify`,
    );
    expect(sent).to.have.length(0);
    expect(store.getMaintenanceSigningKeys(ADDRESS)).to.have.length(3);
  });

  it('refuses a new committee that keeps a key this folder holds', async () => {
    const { signer } = chain(held);
    const { update, proofs } = await handover(signer, [
      held[2],
      next[0],
      next[1],
    ]);
    expect(
      await rejectionOf(prepareCommitteeHandover(signer, update, proofs)),
    ).to.match(/in the committee being replaced, whose keys this host holds/);
  });

  it('refuses when the folder holds fewer keys than have to sign', async () => {
    const { signer } = chain([held[0]]);
    const { update, proofs } = await handover(signer);
    expect(
      await rejectionOf(prepareCommitteeHandover(signer, update, proofs)),
    ).to.match(/holds 1 of the keys of night's committee and 2 have to sign/);
  });

  it('refuses an update that does something other than replace the committee', async () => {
    const { signer } = chain(held);
    const authority = await signer.getMaintenanceAuthority(ADDRESS);
    const remove = {
      kind: 'remove-verifier-key',
      circuit: 'pause',
      version: 'v3',
    } as const;
    for (const batches of [
      [[remove]],
      [[remove], [committeeChange(next.map(vk))]],
    ]) {
      const update = buildMaintenanceUpdate({
        contract: 'night',
        address: ADDRESS,
        authority,
        batches,
      });
      expect(
        await rejectionOf(prepareCommitteeHandover(signer, update, [])),
      ).to.match(/is not a hand-over/);
    }
  });

  it('builds no hand-over to a committee of no key, one key or a key twice', async () => {
    const { signer } = chain(held);
    for (const committee of [[], [next[0]], [next[0], next[1], next[0]]]) {
      expect(await rejectionOf(handover(signer, committee))).to.match(
        /the new committee: (at least 3 keys|the same key is listed twice)/,
      );
    }
  });

  it('keeps the held keys when the chain does not hold the new committee afterwards', async () => {
    const { signer, store } = chain(held, false);
    const { update, proofs } = await handover(signer);
    const prepared = await prepareCommitteeHandover(signer, update, proofs);
    expect(
      await rejectionOf(sendCommitteeHandover(signer, prepared, () => {})),
    ).to.match(/is not what the update leaves/);
    expect(store.getMaintenanceSigningKeys(ADDRESS)).to.have.length(3);
  });

  it('sends nothing once another update moved the counter or the committee', async () => {
    const { signer, move } = chain(held);
    const { update, proofs } = await handover(signer);
    const prepared = await prepareCommitteeHandover(signer, update, proofs);
    move({ committee: held.map(vk), threshold: 2, counter: 4n });
    expect(
      await rejectionOf(
        readyMaintenance(signer, prepared.update, prepared.signatures),
      ),
    ).to.match(/another update landed since it was built/);
    move({ committee: next.map(vk), threshold: 2, counter: 3n });
    expect(
      await rejectionOf(
        readyMaintenance(signer, prepared.update, prepared.signatures),
      ),
    ).to.match(/not the one the update was built against/);
  });
});

describe('ownership transfer', () => {
  const holder = {
    coinPublicKey: new Uint8Array(32).fill(1),
    secretNonce: new Uint8Array(32).fill(2),
  };

  function signerOn(
    igp: SimulatedContract,
    identity: typeof holder | null,
    transfers = true,
  ): MidnightSigner {
    const data = async () => (await igp.requireContractState(igp.address)).data;
    return {
      ownerIdentity: async () => identity,
      isOwner: async (
        contract: 'igp',
        _address: string,
        owner: typeof holder,
      ) => passesOwnerCheck(contract, await data(), owner),
      getOwnerCommitment: async (contract: 'igp') =>
        bytesToHex(
          await igp.runCircuit<Uint8Array>(contract, await data(), 'owner'),
        ),
      transferOwnership: async (
        _contract: string,
        _address: string,
        id: Uint8Array,
      ) => {
        if (transfers) await igp.call('transferOwnership', [id]);
        return { txId: 'tx', blockHeight: 1 };
      },
    } as unknown as MidnightSigner;
  }

  it('moves ownership to the new id, which then passes the owner check', async () => {
    const igp = await deployIgp();
    const signer = signerOn(igp, SIMULATED_OWNER);
    const holderId = await ownerIdOf('igp', holder);
    const { ownerId, commitment } = await prepareOwnershipTransfer(
      signer,
      'igp',
      igp.address,
      holderId,
    );
    expect(ownerId).to.equal(
      bytesToHex(await ownerIdOf('igp', SIMULATED_OWNER)),
    );
    const receipt = await sendOwnershipTransfer(
      signer,
      'igp',
      igp.address,
      holderId,
    );
    expect(receipt.commitment).to.not.equal(commitment);
    const state = (await igp.requireContractState(igp.address)).data;
    expect(await passesOwnerCheck('igp', state, holder)).to.equal(true);
    expect(await passesOwnerCheck('igp', state, SIMULATED_OWNER)).to.equal(
      false,
    );
  });

  it('refuses a folder with no secret, the id it already is, and a folder that is not the owner', async () => {
    const igp = await deployIgp();
    const holderId = await ownerIdOf('igp', holder);
    expect(
      await rejectionOf(
        prepareOwnershipTransfer(
          signerOn(igp, null),
          'igp',
          igp.address,
          holderId,
        ),
      ),
    ).to.match(/holds no owner secret for igp/);
    expect(
      await rejectionOf(
        prepareOwnershipTransfer(
          signerOn(igp, SIMULATED_OWNER),
          'igp',
          igp.address,
          await ownerIdOf('igp', SIMULATED_OWNER),
        ),
      ),
    ).to.match(/already act as on igp/);
    expect(
      await rejectionOf(
        prepareOwnershipTransfer(
          signerOn(igp, holder),
          'igp',
          igp.address,
          await ownerIdOf('igp', SIMULATED_OWNER),
        ),
      ),
    ).to.match(/are not the owner of igp/);
  });

  it('fails when the folder still passes as owner after the transfer', async () => {
    const igp = await deployIgp();
    expect(
      await rejectionOf(
        sendOwnershipTransfer(
          signerOn(igp, SIMULATED_OWNER, false),
          'igp',
          igp.address,
          await ownerIdOf('igp', holder),
        ),
      ),
    ).to.match(/still passes as its owner/);
  });
});
