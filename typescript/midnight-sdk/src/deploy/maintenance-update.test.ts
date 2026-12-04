import { fileURLToPath } from 'node:url';

import * as ledger from '@midnightntwrk/ledger-v9';
import { expect } from 'chai';

import { operationVersionForKey, readVerifierKeys } from './chunked-deploy.js';
import { formatVerifyingKey } from './maintenance-committee.js';
import {
  type MaintenanceAuthority,
  type MaintenanceChange,
  type MaintenanceSignatureFile,
  type MaintenanceUpdateFile,
  buildMaintenanceUpdate,
  committeeChange,
  maintenanceUpdateProblems,
  parseMaintenanceSignatures,
  parseMaintenanceUpdate,
  signMaintenanceUpdate,
  signedMaintenanceUpdates,
  verifierKeyChanges,
} from './maintenance-update.js';

const ADDRESS = 'ab'.repeat(32);
const [A, B, C, D, E, F, G] = Array.from({ length: 7 }, () =>
  ledger.sampleSigningKey(),
);
const vk = (key: ledger.SigningKey) => ledger.signatureVerifyingKey(key);
const name = (key: ledger.SigningKey) => formatVerifyingKey(vk(key));

const authority: MaintenanceAuthority = {
  committee: [vk(A), vk(B), vk(C)],
  threshold: 2,
  counter: 5n,
};

// The ledger reads every inserted key, so the tests insert real ones.
const KEYS = readVerifierKeys(
  fileURLToPath(new URL('../../artifacts/igp', import.meta.url)),
).map((entry) => entry.key);

function rotation(): MaintenanceUpdateFile {
  return buildMaintenanceUpdate({
    contract: 'night',
    address: `0x${ADDRESS.toUpperCase()}`,
    authority,
    batches: [[committeeChange([vk(D), vk(E), vk(F)])]],
  });
}

const reparse = (update: unknown) =>
  parseMaintenanceUpdate(JSON.stringify(update), 'update.json');

describe('maintenance update files', () => {
  it('signs over the ledger envelope of the address, the changes and the counter', () => {
    const update = rotation();
    const expected = new ledger.MaintenanceUpdate(
      ADDRESS,
      [
        new ledger.ReplaceAuthority(
          new ledger.ContractMaintenanceAuthority([vk(D), vk(E), vk(F)], 2, 6n),
        ),
      ],
      5n,
    ).dataToSign;
    expect(update.address).to.equal(ADDRESS);
    expect(update.updates).to.have.length(1);
    expect(update.updates[0].counter).to.equal('5');
    expect(update.updates[0].dataToSign).to.equal(
      Buffer.from(expected).toString('hex'),
    );
    expect(Buffer.from(expected.slice(0, 64)).toString('latin1')).to.include(
      'contract-maintenance-update-signing-envelope[v3]',
    );
  });

  it('reads back what it wrote', () => {
    const update = rotation();
    expect(reparse(update)).to.deep.equal(update);
  });

  it('refuses a file changed after it was built', () => {
    const update = rotation();
    const change = update.updates[0].changes[0];
    if (change.kind !== 'replace-committee') throw new Error('unexpected');
    change.committee[2] = formatVerifyingKey(vk(A));
    expect(() => reparse(update)).to.throw(/changed after it was built/);

    const moved = rotation();
    moved.updates[0].counter = '6';
    expect(() => reparse(moved)).to.throw(/changed after it was built/);
  });

  it('refuses a replacement committee one key could run or one lost key could lock', () => {
    for (const threshold of [1, 3]) {
      const update = rotation();
      (update.updates[0].changes[0] as { threshold: number }).threshold =
        threshold;
      expect(() => reparse(update)).to.throw(
        new RegExp(`needs 2 signatures, this one asks for ${threshold}`),
      );
    }
    const short = rotation();
    (short.updates[0].changes[0] as { committee: string[] }).committee.pop();
    expect(() => reparse(short)).to.throw(/at least 3 keys/);
  });

  it('builds and signs no committee of no key, one key or a key twice, or with another threshold', () => {
    const build = (change: MaintenanceChange) => () =>
      buildMaintenanceUpdate({
        contract: 'night',
        address: ADDRESS,
        authority,
        batches: [[change]],
      });
    expect(build(committeeChange([]))).to.throw(
      'the new committee: at least 3 keys are needed for a threshold of 2, got 0',
    );
    expect(build(committeeChange([vk(D)]))).to.throw(/got 1/);
    expect(build(committeeChange([vk(D), vk(E), vk(D)]))).to.throw(
      /listed twice/,
    );
    for (const threshold of [1, 3]) {
      expect(
        build({
          kind: 'replace-committee',
          committee: [D, E, F].map(name),
          threshold,
        }),
      ).to.throw(`this one asks for ${threshold}`);
    }
    const edited = rotation();
    edited.updates[0].changes = [committeeChange([vk(D)])];
    expect(() => signMaintenanceUpdate(edited, A)).to.throw(/got 1/);
  });

  it('keeps a committee replacement last', () => {
    expect(() =>
      buildMaintenanceUpdate({
        contract: 'night',
        address: ADDRESS,
        authority,
        batches: [
          [committeeChange([vk(D), vk(E), vk(F)])],
          [{ kind: 'remove-verifier-key', circuit: 'pause', version: 'v3' }],
        ],
      }),
    ).to.throw(/has to be in the last update/);
  });

  it('numbers its updates from the counter the chain holds, one after another', () => {
    const update = buildMaintenanceUpdate({
      contract: 'igp',
      address: ADDRESS,
      authority,
      batches: [
        [{ kind: 'remove-verifier-key', circuit: 'a', version: 'v3' }],
        [{ kind: 'remove-verifier-key', circuit: 'b', version: 'v3' }],
      ],
    });
    expect(update.updates.map((step) => step.counter)).to.deep.equal([
      '5',
      '6',
    ]);
    const skipped = structuredClone(update);
    skipped.updates[1].counter = '7';
    expect(() => reparse(skipped)).to.throw(/not consecutive at update 2/);
  });

  it('refuses another format and an unknown contract', () => {
    expect(() => reparse({ ...rotation(), format: 'other' })).to.throw(
      /not a maintenance update file/,
    );
    expect(() => reparse({ ...rotation(), contract: 'mailbox' })).to.throw(
      /unknown contract mailbox/,
    );
  });
});

describe('signing and assembling maintenance updates', () => {
  it('signs with a key the update brings in, and refuses a key in neither committee', () => {
    expect(signMaintenanceUpdate(rotation(), D).signer).to.equal(name(D));
    expect(() => signMaintenanceUpdate(rotation(), G)).to.throw(
      /not in the committee this update was built against \(.*\) and the update does not bring it in/,
    );
    const keys = buildMaintenanceUpdate({
      contract: 'night',
      address: ADDRESS,
      authority,
      batches: [
        [{ kind: 'remove-verifier-key', circuit: 'pause', version: 'v3' }],
      ],
    });
    expect(() => signMaintenanceUpdate(keys, D)).to.throw(
      /does not bring it in/,
    );
  });

  it("places the signatures of two members at their committee indexes, in ascending order, and leaves the new keys' out", () => {
    const update = rotation();
    const files = [C, F, A, D, E]
      .map((key) => signMaintenanceUpdate(update, key))
      .map((file) =>
        parseMaintenanceSignatures(JSON.stringify(file), 'sig.json'),
      );
    const [signed] = signedMaintenanceUpdates(update, files);
    expect(signed.counter).to.equal(5n);
    expect(signed.signatures.map(([index]) => index)).to.deep.equal([0n, 2n]);
    for (const [index, signature] of signed.signatures) {
      expect(
        ledger.verifySignature(
          authority.committee[Number(index)],
          signed.dataToSign,
          signature,
        ),
      ).to.equal(true);
    }
  });

  it('refuses a new committee until every key it brings in has signed, and names the ones that have not', () => {
    const update = rotation();
    const sign = (...keys: ledger.SigningKey[]) =>
      keys.map((key) => signMaintenanceUpdate(update, key));
    expect(() => signedMaintenanceUpdates(update, sign(A, B, D, E))).to.throw(
      `the update at counter 5 has no signature from ${name(F)}, which it brings into the committee`,
    );
    expect(() => signedMaintenanceUpdates(update, sign(A, B))).to.throw(
      `has no signature from ${[D, E, F].map(name).join(', ')}`,
    );
  });

  it("refuses a new key's signature made over another update", () => {
    const update = rotation();
    const other = buildMaintenanceUpdate({
      contract: 'night',
      address: ADDRESS,
      authority,
      batches: [[committeeChange([vk(F), vk(E), vk(D)])]],
    });
    expect(() =>
      signedMaintenanceUpdates(update, [
        ...[A, B, D, E].map((key) => signMaintenanceUpdate(update, key)),
        signMaintenanceUpdate(other, F),
      ]),
    ).to.throw(
      `the signature of ${name(F)} on the update at counter 5 does not verify`,
    );
  });

  it("counts a kept key's one signature for both committees, and needs the new key's", () => {
    // A, B and C give C's place to D.
    const update = buildMaintenanceUpdate({
      contract: 'night',
      address: ADDRESS,
      authority,
      batches: [[committeeChange([vk(A), vk(B), vk(D)])]],
    });
    const sign = (...keys: ledger.SigningKey[]) =>
      keys.map((key) => signMaintenanceUpdate(update, key));
    const [signed] = signedMaintenanceUpdates(update, sign(D, B, A));
    expect(signed.signatures.map(([index]) => index)).to.deep.equal([0n, 1n]);
    expect(() => signedMaintenanceUpdates(update, sign(A, B))).to.throw(
      `has no signature from ${name(D)},`,
    );
    expect(() => signedMaintenanceUpdates(update, sign(A, C, D))).to.throw(
      `has no signature from ${name(B)},`,
    );
  });

  it("refuses fewer members' signatures than the threshold, whatever the new keys signed", () => {
    const update = rotation();
    for (const keys of [[B], [B, D, E, F]]) {
      expect(() =>
        signedMaintenanceUpdates(
          update,
          keys.map((key) => signMaintenanceUpdate(update, key)),
        ),
      ).to.throw(/has 1 good signature\(s\) and the committee needs 2/);
    }
  });

  it('refuses the same member twice', () => {
    const update = rotation();
    const b = signMaintenanceUpdate(update, B);
    expect(() => signedMaintenanceUpdates(update, [b, b])).to.throw(
      /two signature files come from/,
    );
  });

  it('refuses a signature made over another update', () => {
    const update = rotation();
    const other = buildMaintenanceUpdate({
      contract: 'night',
      address: ADDRESS,
      authority,
      batches: [[committeeChange([vk(D), vk(E), vk(A)])]],
    });
    const forged: MaintenanceSignatureFile = signMaintenanceUpdate(other, B);
    expect(() =>
      signedMaintenanceUpdates(update, [
        signMaintenanceUpdate(update, A),
        forged,
      ]),
    ).to.throw(/does not verify: it was made over another update/);
  });

  it('refuses signatures for another contract or from outside the committee', () => {
    const update = rotation();
    const a = signMaintenanceUpdate(update, A);
    expect(() =>
      signedMaintenanceUpdates(update, [
        { ...a, address: 'cd'.repeat(32) },
        signMaintenanceUpdate(update, B),
      ]),
    ).to.throw(/are for (cd){32}, not/);
    expect(() =>
      signedMaintenanceUpdates(update, [a, { ...a, signer: name(G) }]),
    ).to.throw(
      /is not in the committee the update was built against and the update does not bring it in/,
    );
  });

  it('refuses a malformed signature file', () => {
    expect(() =>
      parseMaintenanceSignatures(
        JSON.stringify({
          ...signMaintenanceUpdate(rotation(), A),
          signatures: [{ counter: 5 }],
        }),
        'sig.json',
      ),
    ).to.throw(/malformed signature entry/);
    expect(() => parseMaintenanceSignatures('{', 'sig.json')).to.throw(
      /not JSON/,
    );
  });
});

describe('verifierKeyChanges', () => {
  const [K0, K1, K2, K3, K4] = KEYS;
  const onChain = new Map([
    ['kept', K0],
    ['stale', K1],
    ['gone', K2],
  ]);

  it('removes extra keys, replaces wrong ones in one update and inserts missing ones', () => {
    const build = [
      { circuitId: 'kept', key: K0 },
      { circuitId: 'stale', key: K3 },
      { circuitId: 'added', key: K4 },
    ];
    const batches = verifierKeyChanges(build, onChain, 100_000);
    expect(
      batches.map((changes) =>
        changes.map((change) =>
          change.kind === 'replace-committee'
            ? change.kind
            : `${change.kind}:${change.circuit}`,
        ),
      ),
    ).to.deep.equal([
      [
        'remove-verifier-key:gone',
        'remove-verifier-key:stale',
        'insert-verifier-key:stale',
        'insert-verifier-key:added',
      ],
    ]);
    const update = buildMaintenanceUpdate({
      contract: 'igp',
      address: ADDRESS,
      authority,
      batches,
    });
    expect(
      maintenanceUpdateProblems(update, {
        authority: { ...authority, counter: 6n },
        verifierKeys: new Map([
          ['kept', K0],
          ['stale', K3],
          ['added', K4],
        ]),
      }),
    ).to.deep.equal([]);
  });

  it('splits the inserted keys into updates under the budget', () => {
    const build = [K0, K1, K2].map((key, i) => ({
      circuitId: `c${i}`,
      key,
    }));
    const batches = verifierKeyChanges(build, new Map(), K0.length + K1.length);
    expect(batches.map((b) => b.length)).to.deep.equal([2, 1]);
    expect(() => verifierKeyChanges(build, new Map(), K0.length - 1)).to.throw(
      /over the .* bytes one update may carry/,
    );
  });

  it('has nothing to change when the chain holds the build', () => {
    const build = [...onChain].map(([circuitId, key]) => ({ circuitId, key }));
    expect(verifierKeyChanges(build, onChain, 100_000)).to.deep.equal([]);
  });
});

describe('maintenanceUpdateProblems', () => {
  const after = {
    authority: { committee: [vk(D), vk(E), vk(F)], threshold: 2, counter: 6n },
    verifierKeys: new Map<string, Uint8Array>(),
  };

  it('is empty when the chain holds what the updates leave', () => {
    expect(maintenanceUpdateProblems(rotation(), after)).to.deep.equal([]);
  });

  it('names a counter, committee or verifier key the chain does not hold', () => {
    expect(
      maintenanceUpdateProblems(rotation(), {
        ...after,
        authority: { ...authority },
      }),
    ).to.deep.equal([
      "the authority's counter is 5, expected 6",
      `the committee is 2 of [${authority.committee.map(formatVerifyingKey).join(', ')}], ` +
        `expected 2 of [${[D, E, F].map((k) => formatVerifyingKey(vk(k))).join(', ')}]`,
    ]);

    const keys = buildMaintenanceUpdate({
      contract: 'night',
      address: ADDRESS,
      authority,
      batches: [
        [
          { kind: 'remove-verifier-key', circuit: 'old', version: 'v3' },
          {
            kind: 'insert-verifier-key',
            circuit: 'new',
            version: operationVersionForKey(KEYS[0]),
            key: Buffer.from(KEYS[0]).toString('hex'),
          },
        ],
      ],
    });
    expect(
      maintenanceUpdateProblems(keys, {
        authority: { ...authority, counter: 6n },
        verifierKeys: new Map([['old', KEYS[1]]]),
      }),
    ).to.deep.equal([
      'old still has a verifier key',
      'new does not have the inserted verifier key',
    ]);
  });
});
