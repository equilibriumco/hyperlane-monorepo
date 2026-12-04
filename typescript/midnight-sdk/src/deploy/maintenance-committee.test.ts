import * as ledger from '@midnightntwrk/ledger-v9';
import { expect } from 'chai';

import {
  MAINTENANCE_THRESHOLD,
  MIN_COMMITTEE_SIZE,
  assertCommitteeShape,
  assertNoKeyKept,
  committeeFromEnv,
  formatVerifyingKey,
  parseCommittee,
  parseSigningKey,
} from './maintenance-committee.js';

const sampledSchnorr = () =>
  ledger.signatureVerifyingKey(ledger.sampleSigningKey()).value;
const KEY_A = sampledSchnorr();
// The compressed secp256k1 generator, a valid ecdsa key.
const KEY_B =
  '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const KEY_C = sampledSchnorr();

describe('parseCommittee', () => {
  it('reads <kind>:<hex> keys, lowercased and trimmed', () => {
    const keys = parseCommittee(
      ` schnorr:${KEY_A.toUpperCase()}, ecdsa:${KEY_B} ,schnorr:${KEY_C}`,
    );
    expect(keys).to.deep.equal([
      { tag: 'schnorr', value: KEY_A },
      { tag: 'ecdsa', value: KEY_B },
      { tag: 'schnorr', value: KEY_C },
    ]);
    expect(keys.map(formatVerifyingKey)).to.deep.equal([
      `schnorr:${KEY_A}`,
      `ecdsa:${KEY_B}`,
      `schnorr:${KEY_C}`,
    ]);
  });

  it('needs at least three keys for the threshold of two', () => {
    expect(MIN_COMMITTEE_SIZE).to.be.greaterThan(MAINTENANCE_THRESHOLD);
    expect(() => parseCommittee(`schnorr:${KEY_A},ecdsa:${KEY_B}`)).to.throw(
      /at least 3 keys/,
    );
  });

  it('refuses a key listed twice', () => {
    expect(() =>
      parseCommittee(`schnorr:${KEY_A},ecdsa:${KEY_B},schnorr:${KEY_A}`),
    ).to.throw(/listed twice/);
  });

  it('refuses an unknown kind, a missing kind and odd hex', () => {
    expect(() =>
      parseCommittee(`ed25519:${KEY_A},ecdsa:${KEY_B},schnorr:${KEY_C}`),
    ).to.throw(/expected <kind>:<hex>/);
    expect(() =>
      parseCommittee(`${KEY_A},ecdsa:${KEY_B},schnorr:${KEY_C}`),
    ).to.throw(/expected <kind>:<hex>/);
    expect(() =>
      parseCommittee(`schnorr:abc,ecdsa:${KEY_B},schnorr:${KEY_C}`),
    ).to.throw(/not a hex verifying key/);
  });

  it('refuses a key the ledger would refuse at the hand-over', () => {
    expect(() =>
      parseCommittee(
        `schnorr:${'aa'.repeat(31)},schnorr:${KEY_A},schnorr:${KEY_C}`,
      ),
    ).to.throw(
      /'schnorr:a{62}' is not a schnorr verifying key: failed to fill whole buffer/,
    );
    expect(() =>
      parseCommittee(
        `ecdsa:${'cc'.repeat(33)},schnorr:${KEY_A},schnorr:${KEY_C}`,
      ),
    ).to.throw(/is not a ecdsa verifying key/);
  });
});

describe('assertCommitteeShape', () => {
  const keys = [0, 1, 2, 3].map(() =>
    ledger.signatureVerifyingKey(ledger.sampleSigningKey()),
  );

  it('takes three keys or more, none twice, two to sign', () => {
    expect(() => assertCommitteeShape(keys.slice(0, 3), 2, 'c')).to.not.throw();
    expect(() => assertCommitteeShape(keys, 2, 'c')).to.not.throw();
  });

  it('refuses no key, one key, a key twice and any other threshold', () => {
    expect(() => assertCommitteeShape([], 2, 'c')).to.throw(
      'c: at least 3 keys are needed for a threshold of 2, got 0',
    );
    expect(() => assertCommitteeShape(keys.slice(0, 1), 2, 'c')).to.throw(
      /got 1/,
    );
    expect(() =>
      assertCommitteeShape([keys[0], keys[1], keys[0]], 2, 'c'),
    ).to.throw(/listed twice/);
    for (const threshold of [0, 1, 3]) {
      expect(() =>
        assertCommitteeShape(keys.slice(0, 3), threshold, 'c'),
      ).to.throw(`needs 2 signatures, this one asks for ${threshold}`);
    }
  });
});

describe('committeeFromEnv', () => {
  const saved = process.env.MIDNIGHT_MAINTENANCE_COMMITTEE;

  afterEach(() => {
    if (saved === undefined) delete process.env.MIDNIGHT_MAINTENANCE_COMMITTEE;
    else process.env.MIDNIGHT_MAINTENANCE_COMMITTEE = saved;
  });

  it('is null when the variable is unset, so the deploy samples a committee', () => {
    delete process.env.MIDNIGHT_MAINTENANCE_COMMITTEE;
    expect(committeeFromEnv()).to.equal(null);
  });

  it('is the parsed list when set', () => {
    process.env.MIDNIGHT_MAINTENANCE_COMMITTEE = `schnorr:${KEY_A},ecdsa:${KEY_B},schnorr:${KEY_C}`;
    expect(committeeFromEnv()?.map((k) => k.value)).to.deep.equal([
      KEY_A,
      KEY_B,
      KEY_C,
    ]);
  });
});

describe('assertNoKeyKept', () => {
  const current = parseCommittee(
    `schnorr:${KEY_A},ecdsa:${KEY_B},schnorr:${KEY_C}`,
  );

  it('lets a committee of other keys replace the held one', () => {
    const others = [0, 1, 2].map(() =>
      ledger.signatureVerifyingKey(ledger.sampleSigningKey()),
    );
    expect(() => assertNoKeyKept(others, current)).to.not.throw();
  });

  it('names a held key the new committee keeps', () => {
    const next = [
      ledger.signatureVerifyingKey(ledger.sampleSigningKey()),
      { tag: 'ecdsa' as const, value: KEY_B },
      ledger.signatureVerifyingKey(ledger.sampleSigningKey()),
    ];
    expect(() => assertNoKeyKept(next, current)).to.throw(
      `ecdsa:${KEY_B} is in the committee being replaced`,
    );
  });
});

describe('parseSigningKey', () => {
  it('reads the JSON a sampled key serializes to', () => {
    const key = ledger.sampleSigningKey();
    expect(parseSigningKey(JSON.stringify(key), 'key.json')).to.deep.equal(key);
  });

  it('refuses a file that is not JSON or not a key of a known kind', () => {
    expect(() => parseSigningKey('schnorr:abcd', 'key.json')).to.throw(
      /key.json is not a maintenance key file \(not JSON\)/,
    );
    expect(() =>
      parseSigningKey('{"tag":"ed25519","value":"abcd"}', 'key.json'),
    ).to.throw(/expected \{"tag": "schnorr" or "ecdsa"/);
  });
});
