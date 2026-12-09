import {
  ContractNotFoundError,
  getPublicStates,
} from '@midnight-ntwrk/midnight-js-contracts';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';

import type { ChainMetadataForAltVM } from '@hyperlane-xyz/provider-sdk';
import { assert, strip0x } from '@hyperlane-xyz/utils';

import type { MidnightEndpoints } from '../utils/types.js';

import { decodeContractState } from './contract-state.js';
import {
  loadContractModule,
  type MidnightContractName,
  runReadCircuit,
  witnessesFor,
} from './contracts.js';

export type FetchedContractState = { data: unknown; balance: unknown };

// rpcUrls carry the node endpoint; gatewayUrls carry the indexer GraphQL
// endpoint, the read path for all chain state.
export function resolveEndpoints(
  metadata: ChainMetadataForAltVM,
): MidnightEndpoints {
  const [nodeUrl] = metadata.rpcUrls?.map(({ http }) => http) ?? [];
  assert(nodeUrl, `no rpcUrls in chain metadata for ${metadata.name}`);
  const [indexerGraphqlUrl] =
    metadata.gatewayUrls?.map(({ http }) => http) ?? [];
  assert(
    indexerGraphqlUrl,
    `no gatewayUrls (indexer GraphQL endpoint) in chain metadata for ${metadata.name}`,
  );
  return {
    nodeUrl,
    indexerGraphqlUrl,
    indexerWsUrl: indexerWsUrl(indexerGraphqlUrl),
  };
}

// The indexer serves its subscriptions at the same path plus `/ws`. The URL
// is parsed, so a token in its query stays in the query.
export function indexerWsUrl(indexer: string): string {
  const url = new URL(indexer);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/ws`;
  return url.toString();
}

export class MidnightReadClient {
  constructor(
    readonly chainName: string,
    readonly endpoints: MidnightEndpoints,
  ) {}

  static fromMetadata(metadata: ChainMetadataForAltVM): MidnightReadClient {
    return new MidnightReadClient(metadata.name, resolveEndpoints(metadata));
  }

  async fetchContractState(
    contractAddress: string,
  ): Promise<FetchedContractState | null> {
    const publicDataProvider = indexerPublicDataProvider({
      queryURL: this.endpoints.indexerGraphqlUrl,
      subscriptionURL: this.endpoints.indexerWsUrl,
    });
    try {
      return decodeContractState(
        await getPublicStates(publicDataProvider, strip0x(contractAddress)),
      );
    } catch (err) {
      if (err instanceof ContractNotFoundError) {
        return null;
      }
      throw err;
    }
  }

  async requireContractState(
    contractAddress: string,
  ): Promise<FetchedContractState> {
    const state = await this.fetchContractState(contractAddress);
    if (!state) {
      throw new Error(
        `Midnight contract ${contractAddress} not found on ${this.chainName}`,
      );
    }
    return state;
  }

  async runCircuit<T>(
    contract: MidnightContractName,
    stateData: unknown,
    circuitId: string,
    args: unknown[] = [],
  ): Promise<T> {
    const module = await loadContractModule(contract);
    return runReadCircuit<T>(
      module,
      witnessesFor(contract),
      stateData,
      circuitId,
      args,
    );
  }
}
