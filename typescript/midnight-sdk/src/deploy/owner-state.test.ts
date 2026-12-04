import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { OwnerStateStore, midnightStateDir } from './owner-state.js';

describe('OwnerStateStore', () => {
  let root: string;
  let stateDir: string;

  const mode = (p: string) => fs.statSync(p).mode & 0o777;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-state-'));
    stateDir = path.join(root, 'state');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes the file readable by its owner only, in a directory only its owner can open', () => {
    new OwnerStateStore(stateDir).getOrCreate('night');
    expect(mode(path.join(stateDir, 'owner-state.json'))).to.equal(0o600);
    expect(mode(stateDir)).to.equal(0o700);
  });

  it('tightens a file a save finds readable by others', () => {
    const store = new OwnerStateStore(stateDir);
    store.getOrCreate('night');
    const file = path.join(stateDir, 'owner-state.json');
    fs.chmodSync(file, 0o644);
    store.saveMaintenanceSigningKeys('aa'.repeat(32), ['key']);
    expect(mode(file)).to.equal(0o600);
  });

  it('saves by renaming a new file over the old one, past a temporary file a failed save left', () => {
    const store = new OwnerStateStore(stateDir);
    store.getOrCreate('night');
    const file = path.join(stateDir, 'owner-state.json');
    const before = fs.statSync(file).ino;
    fs.writeFileSync(`${file}.tmp`, '{"partial', { mode: 0o644 });
    store.saveMaintenanceSigningKeys('aa'.repeat(32), ['key']);
    expect(fs.statSync(file).ino).to.not.equal(before);
    expect(mode(file)).to.equal(0o600);
    expect(fs.readdirSync(stateDir)).to.deep.equal(['owner-state.json']);
    expect(store.getSecretNonce('night')).to.not.equal(null);
    expect(store.getMaintenanceSigningKeys('aa'.repeat(32))).to.deep.equal([
      'key',
    ]);
  });

  it('keeps the committee keys a deploy held, in committee order, or none', () => {
    const store = new OwnerStateStore(stateDir);
    const address = 'bb'.repeat(32);
    expect(store.getMaintenanceSigningKeys(address)).to.deep.equal([]);
    const keys = [
      { tag: 'schnorr', value: 'k0' },
      { tag: 'schnorr', value: 'k1' },
      { tag: 'schnorr', value: 'k2' },
    ];
    store.saveMaintenanceSigningKeys(address, keys);
    expect(store.getMaintenanceSigningKeys(address)).to.deep.equal(keys);
    store.saveMaintenanceSigningKeys(address, []);
    expect(store.getMaintenanceSigningKeys(address)).to.deep.equal([]);
  });

  it('reads an entry written before committees as that one key', () => {
    const store = new OwnerStateStore(stateDir);
    store.getOrCreate('night');
    const file = path.join(stateDir, 'owner-state.json');
    const written = JSON.parse(fs.readFileSync(file, 'utf-8'));
    written.maintenanceSigningKeys = {
      ['cc'.repeat(32)]: { tag: 'schnorr', value: 'old' },
    };
    fs.writeFileSync(file, JSON.stringify(written));
    expect(store.getMaintenanceSigningKeys('cc'.repeat(32))).to.deep.equal([
      { tag: 'schnorr', value: 'old' },
    ]);
  });

  it('saves owner secrets made for a transfer, never into a folder that holds owner state', () => {
    const store = new OwnerStateStore(stateDir);
    const nonce = new Uint8Array(32).fill(5);
    store.saveOwnerSecrets({ igp: nonce });
    expect(mode(path.join(stateDir, 'owner-state.json'))).to.equal(0o600);
    expect(store.getSecretNonce('igp')).to.deep.equal(nonce);
    expect(store.getSecretNonce('night')).to.equal(null);
    expect(() => store.saveOwnerSecrets({ night: nonce })).to.throw(
      /owner secrets go into a folder that holds none yet/,
    );
  });

  it('refuses to deploy over an owner secret made for a transfer', () => {
    const store = new OwnerStateStore(stateDir);
    store.saveOwnerSecrets({ night: new Uint8Array(32).fill(5) });
    expect(() => store.getOrCreate('night')).to.throw(
      /made for a transfer of night, not by a deploy/,
    );
  });

  it('stops a deploy while the file is readable by others', () => {
    const store = new OwnerStateStore(stateDir);
    store.assertPrivate();
    store.getOrCreate('night');
    store.assertPrivate();
    fs.chmodSync(path.join(stateDir, 'owner-state.json'), 0o640);
    expect(() => store.assertPrivate()).to.throw(/readable by other users/);
  });
});

describe('midnightStateDir', () => {
  const saved = process.env.MIDNIGHT_STATE_DIR;

  afterEach(() => {
    if (saved === undefined) delete process.env.MIDNIGHT_STATE_DIR;
    else process.env.MIDNIGHT_STATE_DIR = saved;
  });

  it('is a folder per chain in the home directory, or MIDNIGHT_STATE_DIR when set', () => {
    delete process.env.MIDNIGHT_STATE_DIR;
    expect(midnightStateDir('midnightpreview')).to.equal(
      path.join(os.homedir(), '.hyperlane-midnight', 'midnightpreview'),
    );
    process.env.MIDNIGHT_STATE_DIR = '/tmp/elsewhere';
    expect(midnightStateDir('midnightpreview')).to.equal('/tmp/elsewhere');
  });
});
