import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parse as yamlParse } from 'yaml';

import { MergedRegistry } from '@hyperlane-xyz/registry';
import { FileSystemRegistry } from '@hyperlane-xyz/registry/fs';

import { recordIndexFrom } from './core.js';

const CHAIN = 'midnight1';
const PLAIN_URL = 'https://indexer.example/api/v0';
const TOKEN_URL = `${PLAIN_URL}?project_id=secret-token`;

function registryWith(metadata: string | undefined): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-'));
  if (metadata !== undefined) {
    fs.mkdirSync(path.join(dir, 'chains', CHAIN), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'chains', CHAIN, 'metadata.yaml'),
      metadata,
    );
  }
  return dir;
}

function readMetadata(dir: string): any {
  return yamlParse(
    fs.readFileSync(path.join(dir, 'chains', CHAIN, 'metadata.yaml'), 'utf8'),
  );
}

describe('recordIndexFrom', () => {
  it('writes index.from into each registry without copying fields between them', async () => {
    const main = registryWith(
      `name: ${CHAIN}\nprotocol: midnight\ndomainId: 1234\ngatewayUrls:\n  - http: ${PLAIN_URL}\n`,
    );
    const tokens = registryWith(`gatewayUrls:\n  - http: ${TOKEN_URL}\n`);
    const registry = new MergedRegistry({
      registries: [
        new FileSystemRegistry({ uri: main }),
        new FileSystemRegistry({ uri: tokens }),
      ],
    });

    expect(await recordIndexFrom(registry, CHAIN, 42)).to.equal(true);

    expect(
      fs.readFileSync(
        path.join(main, 'chains', CHAIN, 'metadata.yaml'),
        'utf8',
      ),
    ).not.to.contain('secret-token');
    expect(readMetadata(main)).to.deep.equal({
      name: CHAIN,
      protocol: 'midnight',
      domainId: 1234,
      gatewayUrls: [{ http: PLAIN_URL }],
      index: { from: 42 },
    });
    expect(readMetadata(tokens)).to.deep.equal({
      gatewayUrls: [{ http: TOKEN_URL }],
      index: { from: 42 },
    });
  });

  it('records nothing when no registry holds the chain', async () => {
    const registry = new MergedRegistry({
      registries: [new FileSystemRegistry({ uri: registryWith(undefined) })],
    });
    expect(await recordIndexFrom(registry, CHAIN, 42)).to.equal(false);
  });
});
