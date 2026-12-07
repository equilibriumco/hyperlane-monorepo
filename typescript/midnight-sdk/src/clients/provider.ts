import type { ContractState } from '@midnight-ntwrk/compact-runtime';
import { nativeToken } from '@midnightntwrk/ledger-v9';

import type { ChainMetadataForAltVM } from '@hyperlane-xyz/provider-sdk';
import {
  type IProvider,
  type ReqEstimateTransactionFee,
  type ReqGetBalance,
  type ReqGetBridgedSupply,
  type ReqGetRemoteRouters,
  type ReqGetToken,
  type ReqGetTotalSupply,
  type ReqIsMessageDelivered,
  type ReqQuoteRemoteTransfer,
  type ReqRemoteTransfer,
  type ResEstimateTransactionFee,
  type ResGetRemoteRouters,
  type ResGetToken,
  type ResQuoteRemoteTransfer,
  TokenType,
} from '@hyperlane-xyz/provider-sdk/altvm';
import type { WarpArtifactConfig } from '@hyperlane-xyz/provider-sdk/warp';
import { ProtocolType, isEVMLike } from '@hyperlane-xyz/utils';

import { onChainVerifierKeys } from '../deploy/chunked-deploy.js';
import type { MaintenanceAuthority } from '../deploy/maintenance-update.js';
import { bytesToHex, hexToBytes } from '../utils/conversion.js';
import type { MidnightTransaction } from '../utils/types.js';

import { type MidnightContractName, passesOwnerCheck } from './contracts.js';
import { MidnightIndexerClient } from './indexer.js';
import { MidnightReadClient } from './read-client.js';
import { readDestinationGas, readRemoteRouters } from './state.js';

// What the transfer builder takes: the shared request, and the kind of chain
// the transfer goes to. A domain number does not say it, and the recipient is
// checked against it.
export type ReqMidnightRemoteTransfer = ReqRemoteTransfer & {
  destinationProtocol: ProtocolType;
};

// Fallback when the night contract holds no destination_gas for a domain;
// callers override via customHookMetadata / gasLimit.
const DEFAULT_TRANSFER_GAS_LIMIT = 200_000n;

export class MidnightProvider implements IProvider<MidnightTransaction> {
  protected constructor(
    protected readonly metadata: ChainMetadataForAltVM,
    protected readonly client: MidnightReadClient,
    protected readonly indexer: MidnightIndexerClient,
  ) {}

  // Construction never dials the network, so a sync factory is safe; the async
  // connect is only there for the interface.
  static fromMetadata(metadata: ChainMetadataForAltVM): MidnightProvider {
    const client = MidnightReadClient.fromMetadata(metadata);
    return new MidnightProvider(
      metadata,
      client,
      new MidnightIndexerClient(client.endpoints.indexerGraphqlUrl),
    );
  }

  static async connect(
    metadata: ChainMetadataForAltVM,
  ): Promise<MidnightProvider> {
    return MidnightProvider.fromMetadata(metadata);
  }

  protected fetchContractState(contractAddress: string) {
    return this.client.fetchContractState(contractAddress);
  }

  protected requireContractState(contractAddress: string) {
    return this.client.requireContractState(contractAddress);
  }

  protected runNightCircuit<T>(
    stateData: unknown,
    circuitId: string,
    args: unknown[] = [],
  ): Promise<T> {
    return this.client.runCircuit<T>('night', stateData, circuitId, args);
  }

  // The IGP adds its stored per-destination overhead on top of whatever this
  // returns.
  protected async resolveTransferGasLimit(
    tokenAddress: string,
    destinationDomainId: number,
    override?: string,
  ): Promise<bigint> {
    if (override) return BigInt(override);
    const state = await this.requireContractState(tokenAddress);
    const entry = readDestinationGas(state.data).find(
      (e) => e.domainId === destinationDomainId,
    );
    const gas = entry ? BigInt(entry.gas) : 0n;
    return gas > 0n ? gas : DEFAULT_TRANSFER_GAS_LIMIT;
  }

  // The committee, threshold and replay counter a contract holds now.
  async getMaintenanceAuthority(
    contractAddress: string,
  ): Promise<MaintenanceAuthority> {
    const { maintenanceAuthority } = (await this.requireContractState(
      contractAddress,
    )) as unknown as ContractState;
    return {
      committee: maintenanceAuthority.committee.map(({ tag, value }) => ({
        tag,
        value,
      })),
      threshold: maintenanceAuthority.threshold,
      counter: BigInt(maintenanceAuthority.counter),
    };
  }

  async getVerifierKeys(
    contractAddress: string,
  ): Promise<Map<string, Uint8Array>> {
    return onChainVerifierKeys(
      (await this.requireContractState(
        contractAddress,
      )) as unknown as ContractState,
    );
  }

  // The commitment the owner check compares against. It changes with every
  // transfer, so it tells nobody who the owner is.
  async getOwnerCommitment(
    contract: MidnightContractName,
    contractAddress: string,
  ): Promise<string> {
    const state = await this.requireContractState(contractAddress);
    return bytesToHex(
      await this.client.runCircuit<Uint8Array>(contract, state.data, 'owner'),
    );
  }

  async isOwner(
    contract: MidnightContractName,
    contractAddress: string,
    owner: { coinPublicKey: Uint8Array; secretNonce: Uint8Array },
  ): Promise<boolean> {
    const state = await this.requireContractState(contractAddress);
    return passesOwnerCheck(contract, state.data, owner);
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.indexer.getBlockHeight();
      return true;
    } catch {
      return false;
    }
  }

  getRpcUrls(): string[] {
    return this.metadata.rpcUrls?.map(({ http }) => http) ?? [];
  }

  async getHeight(): Promise<number> {
    return this.indexer.getBlockHeight();
  }

  // Contract balances live on the ContractState balance map, since
  // queryUnshieldedBalances returns nothing for a contract address.
  async getBalance(req: ReqGetBalance): Promise<bigint> {
    if (req.address.startsWith('mn')) {
      throw new Error(
        'MidnightProvider.getBalance: wallet addresses require a synced wallet; ' +
          'only contract addresses are supported on the read-only provider',
      );
    }
    const state = await this.requireContractState(req.address);
    return readNativeBalance(state.balance);
  }

  // The indexer has no total-supply query for native NIGHT.
  async getTotalSupply(_req: ReqGetTotalSupply): Promise<bigint> {
    return 0n;
  }

  // Fees are paid in DUST (generated by held NIGHT, never spent from the
  // balance), so there is no native-token fee to estimate.
  async estimateTransactionFee(
    _req: ReqEstimateTransactionFee<MidnightTransaction>,
  ): Promise<ResEstimateTransactionFee> {
    return { gasUnits: 0n, gasPrice: 0, fee: 0n };
  }

  async isMessageDelivered(req: ReqIsMessageDelivered): Promise<boolean> {
    const state = await this.fetchContractState(req.mailboxAddress);
    if (!state) {
      return false;
    }
    const result = await this.runNightCircuit<unknown>(
      state.data,
      'isDelivered',
      [hexToBytes(req.messageId)],
    );
    return Boolean(result);
  }

  // The night contract is a monolith, so mailbox, ISM, hook, and warp token all
  // share one address. Owner is the ZOwnablePK commitment, not a wallet
  // address, and NIGHT's name/symbol come from chain metadata.
  async getToken(req: ReqGetToken): Promise<ResGetToken> {
    const state = await this.requireContractState(req.tokenAddress);
    const [owner, localDecimals] = await Promise.all([
      this.runNightCircuit<Uint8Array>(state.data, 'owner'),
      this.runNightCircuit<bigint>(state.data, 'localDecimals'),
    ]);
    const native = this.metadata.nativeToken;
    return {
      address: req.tokenAddress,
      owner: bytesToHex(owner),
      tokenType: TokenType.native,
      mailboxAddress: req.tokenAddress,
      ismAddress: req.tokenAddress,
      hookAddress: req.tokenAddress,
      denom: native?.denom ?? native?.symbol ?? 'NIGHT',
      name: native?.name ?? 'NIGHT',
      symbol: native?.symbol ?? 'NIGHT',
      decimals: native?.decimals ?? Number(localDecimals),
    };
  }

  async getRemoteRouters(
    req: ReqGetRemoteRouters,
  ): Promise<ResGetRemoteRouters> {
    const state = await this.requireContractState(req.tokenAddress);
    const destinationGas = new Map(
      readDestinationGas(state.data).map((e) => [e.domainId, e.gas]),
    );
    return {
      address: req.tokenAddress,
      remoteRouters: readRemoteRouters(state.data).map(
        ({ domainId, router }) => ({
          receiverDomainId: domainId,
          receiverAddress: router,
          gas: destinationGas.get(domainId) ?? '0',
        }),
      ),
    };
  }

  async getBridgedSupply(req: ReqGetBridgedSupply): Promise<bigint> {
    const state = await this.requireContractState(req.tokenAddress);
    return readNativeBalance(state.balance);
  }

  async isPaused(nightAddress: string): Promise<boolean> {
    const state = await this.requireContractState(nightAddress);
    return Boolean(await this.runNightCircuit(state.data, 'isPaused'));
  }

  // The IGP is a separate contract that the token does not reference
  // on-chain, so its address must arrive as customHookAddress. An optional
  // customHookMetadata overrides the gas limit (decimal or 0x-hex).
  async quoteRemoteTransfer(
    req: ReqQuoteRemoteTransfer,
  ): Promise<ResQuoteRemoteTransfer> {
    const igpAddress = req.customHookAddress;
    if (!igpAddress) {
      throw new Error(
        'MidnightProvider.quoteRemoteTransfer: pass the IGP contract address as customHookAddress',
      );
    }
    const state = await this.requireContractState(igpAddress);
    const destination = BigInt(req.destinationDomainId);
    const registered = await this.client.runCircuit<boolean>(
      'igp',
      state.data,
      'isRegistered',
      [destination],
    );
    if (!registered) {
      throw new Error(
        `destination ${req.destinationDomainId} has no gas oracle on IGP ${igpAddress}`,
      );
    }
    const gasLimit = await this.resolveTransferGasLimit(
      req.tokenAddress,
      req.destinationDomainId,
      req.customHookMetadata,
    );
    const amount = await this.client.runCircuit<bigint>(
      'igp',
      state.data,
      'quoteDispatch',
      [destination, gasLimit],
    );
    return {
      denom: this.metadata.nativeToken?.denom ?? 'NIGHT',
      amount,
    };
  }

  // Deploys cost DUST, not native NIGHT.
  async getMinGasForWarpDeploy(
    _warpConfig: WarpArtifactConfig,
  ): Promise<bigint> {
    return 0n;
  }

  // Not part of IProvider; the SDK token adapter calls it, following aleo.
  // Builds the transferRemote call plus the payForGas follow-up the signer runs
  // once the messageId is known.
  async getRemoteTransferTransaction(
    req: ReqMidnightRemoteTransfer,
  ): Promise<MidnightTransaction> {
    const recipient = hexToBytes(req.recipient);
    if (recipient.length !== 32) {
      throw new Error(
        `recipient must be 32 bytes (bytes32-padded), got ${req.recipient}`,
      );
    }
    if (recipient.every((b) => b === 0)) {
      throw new Error('recipient must not be all zero');
    }
    const knownProtocols: ProtocolType[] = Object.values(ProtocolType).filter(
      (p) => p !== ProtocolType.Unknown,
    );
    if (!knownProtocols.includes(req.destinationProtocol)) {
      throw new Error(
        'destinationProtocol must say what kind of chain the transfer goes to ' +
          `(${knownProtocols.join(', ')}), got ${req.destinationProtocol}: ` +
          'the recipient is checked against it',
      );
    }
    // An EVM router mints to the last 20 bytes and reverts on anything in the
    // first 12. night has no refund, so that NIGHT would stay in the escrow.
    if (
      isEVMLike(req.destinationProtocol) &&
      recipient.subarray(0, 12).some((b) => b !== 0)
    ) {
      throw new Error(
        `recipient ${req.recipient} is not an EVM address: the first 12 of its 32 bytes must be zero, or the destination cannot mint to it`,
      );
    }
    if (!req.customHookAddress) {
      throw new Error(
        'Midnight remote transfers need the IGP contract address as customHook ' +
          '(set igpTokenAddressOrDenom on the warp route token)',
      );
    }
    const gasLimit = await this.resolveTransferGasLimit(
      req.tokenAddress,
      req.destinationDomainId,
      req.gasLimit || undefined,
    );
    return {
      annotation:
        `Transfer ${req.amount} to domain ${req.destinationDomainId} ` +
        `and pay for ${gasLimit} gas`,
      contract: 'night',
      contractAddress: req.tokenAddress,
      circuit: 'transferRemote',
      args: [BigInt(req.destinationDomainId), recipient, BigInt(req.amount)],
      payForGas: {
        igpAddress: req.customHookAddress,
        destinationDomainId: req.destinationDomainId,
        gasLimit: gasLimit.toString(),
        amount: req.maxFee.amount,
      },
    };
  }
}

// The map is keyed by TokenType objects, so a `get()` by identity never
// matches; compare tag and raw against `nativeToken()` instead.
function readNativeBalance(balanceMap: unknown): bigint {
  if (!(balanceMap instanceof Map)) {
    return 0n;
  }
  const native = nativeToken() as { tag: string; raw: unknown };
  for (const [token, amount] of balanceMap as Map<
    { tag: string; raw: unknown },
    bigint | number
  >) {
    if (token?.tag === native.tag && token?.raw === native.raw) {
      return BigInt(amount);
    }
  }
  return 0n;
}
