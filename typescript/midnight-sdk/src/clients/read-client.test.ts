import { expect } from 'chai';

import { indexerWsUrl } from './read-client.js';

describe('indexerWsUrl', () => {
  it('adds /ws to the path and swaps the scheme', () => {
    expect(indexerWsUrl('http://127.0.0.1:8088/api/v3/graphql')).to.equal(
      'ws://127.0.0.1:8088/api/v3/graphql/ws',
    );
    expect(
      indexerWsUrl('https://indexer.preview.midnight.network/api/v4/graphql'),
    ).to.equal('wss://indexer.preview.midnight.network/api/v4/graphql/ws');
  });

  // Blockfrost takes its project token in the query.
  it('keeps a token in the query', () => {
    expect(
      indexerWsUrl(
        'https://midnight-preprod.blockfrost.io/api/v0?project_id=abc',
      ),
    ).to.equal('wss://midnight-preprod.blockfrost.io/api/v0/ws?project_id=abc');
  });
});
