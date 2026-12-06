import { strip0x } from '@hyperlane-xyz/utils';

const BLOCK_QUERY_TIMEOUT_MS = 30_000;

// The indexer is the read path for chain state; the node RPC exposes no
// query surface comparable to EVM JSON-RPC.
export class MidnightIndexerClient {
  constructor(private readonly graphqlUrl: string) {}

  async query<T>(
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(this.graphqlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    if (!response.ok) {
      throw new Error(
        `Midnight indexer request failed: ${response.status} ${response.statusText}`,
      );
    }
    const body = (await response.json()) as {
      data?: T;
      errors?: { message: string }[];
    };
    if (body.errors?.length) {
      throw new Error(
        `Midnight indexer query failed: ${body.errors.map((e) => e.message).join('; ')}`,
      );
    }
    if (body.data === undefined || body.data === null) {
      throw new Error('Midnight indexer returned no data');
    }
    return body.data;
  }

  async getBlockHeight(): Promise<number> {
    const data = await this.query<{ block: { height: number } | null }>(
      `query { block { height } }`,
    );
    if (!data.block) {
      throw new Error('Midnight indexer has no blocks yet');
    }
    return data.block.height;
  }

  /** The latest block, or the one at `height`; null when there is none. */
  async block(
    height?: number,
  ): Promise<{ height: number; hash: string } | null> {
    const data = await this.query<{
      block: { height: number; hash: string } | null;
    }>(
      `query ($offset: BlockOffset) { block(offset: $offset) { height hash } }`,
      height === undefined ? undefined : { offset: { height } },
      AbortSignal.timeout(BLOCK_QUERY_TIMEOUT_MS),
    );
    return data.block;
  }

  // The transaction behind the contract's newest state the indexer serves. It
  // moves with every transaction that lands on the contract.
  async latestContractTransaction(
    contractAddress: string,
  ): Promise<string | undefined> {
    const data = await this.query<{
      contractAction: { transaction: { hash: string } } | null;
    }>(
      `query ($address: HexEncoded!) { contractAction(address: $address) { transaction { hash } } }`,
      { address: strip0x(contractAddress) },
    );
    return data.contractAction?.transaction.hash;
  }
}
