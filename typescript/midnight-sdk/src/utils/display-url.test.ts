import { expect } from 'chai';

import { displayUrl, scrubUrls } from './display-url.js';

const TOKEN = 'preprodAbC123xyz';

describe('displayUrl', () => {
  it('hides the whole query', () => {
    expect(
      displayUrl(
        `https://midnight-preprod.blockfrost.io/api/v0?project_id=${TOKEN}&a=1`,
      ),
    ).to.equal('https://midnight-preprod.blockfrost.io/api/v0?***');
  });

  it('hides a user name and password', () => {
    expect(displayUrl('https://user:secret@node.test/rpc')).to.equal(
      'https://***:***@node.test/rpc',
    );
  });

  it('leaves a URL with nothing to hide as it is', () => {
    for (const url of [
      'https://indexer.preview.midnight.network/api/v4/graphql',
      'http://127.0.0.1:9944',
    ]) {
      expect(displayUrl(url)).to.equal(url);
    }
  });

  it('does not echo what it cannot parse', () => {
    expect(displayUrl(`not a url ${TOKEN}`)).to.equal('<unparsable URL>');
  });
});

describe('scrubUrls', () => {
  it('hides the token in every URL in a message and keeps the rest', () => {
    const scrubbed = scrubUrls(
      `disconnected from wss://rpc.midnight-preprod.blockfrost.io?project_id=${TOKEN}: 1006, ` +
        `indexer "https://midnight-preprod.blockfrost.io/api/v0?project_id=${TOKEN}".`,
    );
    expect(scrubbed).not.to.contain(TOKEN);
    expect(scrubbed).to.equal(
      'disconnected from wss://rpc.midnight-preprod.blockfrost.io/?***: 1006, ' +
        'indexer "https://midnight-preprod.blockfrost.io/api/v0?***".',
    );
  });
});
