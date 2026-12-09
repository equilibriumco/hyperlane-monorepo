import { expect } from 'chai';

import { privateStatePassword } from './private-state-password.js';

describe('privateStatePassword', () => {
  const saved = process.env.MIDNIGHT_STATE_PASSWORD;

  afterEach(() => {
    if (saved === undefined) delete process.env.MIDNIGHT_STATE_PASSWORD;
    else process.env.MIDNIGHT_STATE_PASSWORD = saved;
  });

  it('is required off a local devnet', () => {
    delete process.env.MIDNIGHT_STATE_PASSWORD;
    expect(() => privateStatePassword('preprod')).to.throw(
      /MIDNIGHT_STATE_PASSWORD is required on preprod/,
    );
  });

  it('is the one set, on any network', () => {
    process.env.MIDNIGHT_STATE_PASSWORD = 'From-The-Operator-7';
    expect(privateStatePassword('preprod')).to.equal('From-The-Operator-7');
    expect(privateStatePassword('undeployed')).to.equal('From-The-Operator-7');
  });

  it("is held to Midnight.js's rules", () => {
    process.env.MIDNIGHT_STATE_PASSWORD = 'from-the-operator';
    expect(() => privateStatePassword('preprod')).to.throw(
      /MIDNIGHT_STATE_PASSWORD: Password must contain at least 3/,
    );
  });

  it('falls back to the devnet one on a local devnet', () => {
    delete process.env.MIDNIGHT_STATE_PASSWORD;
    expect(privateStatePassword('undeployed')).to.be.a('string').and.not.be
      .empty;
  });
});
