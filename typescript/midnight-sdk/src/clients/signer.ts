import * as path from 'node:path';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { type MaintenanceUpdate, nativeToken } from '@midnightntwrk/ledger-v9';

import type { ChainMetadataForAltVM } from '@hyperlane-xyz/provider-sdk';
import type {
  ISigner,
  ReqGetBalance,
  ResFeeTokenBalance,
} from '@hyperlane-xyz/provider-sdk/altvm';
import { sleep } from '@hyperlane-xyz/utils';

import { submitMaintenanceUpdate } from '../deploy/chunked-deploy.js';
import {
  artifactsPathFor,
  deployContractInstance,
} from '../deploy/deploy-contract.js';
import {
  OwnerStateStore,
  decodeCoinPublicKey,
  midnightStateDir,
  userPkEither,
} from '../deploy/owner-state.js';
import {
  createProviders,
  type ContractProviders,
} from '../deploy/providers.js';
import { privateStatePassword as privateStateStorePassword } from '../deploy/private-state-password.js';
import {
  type SavedWallet,
  WalletPartError,
  WalletStateFile,
} from '../deploy/wallet-state.js';
import {
  createWallet,
  deriveUnshieldedKeystore,
  getUnshieldedAddress,
  minimumDustSpecks,
  registerNightForDust,
  savedWallet,
  syncedCoinPublicKeyHex,
  syncsWhileMoving,
  waitForSync,
  type WalletContext,
  type WalletEndpoints,
} from '../deploy/wallet.js';
import { bytesToHex, hexToBytes } from '../utils/conversion.js';
import { rethrowWithCauses } from '../utils/errors.js';
import { defaultLog } from '../utils/log.js';
import type { MidnightTransaction, MidnightTxReceipt } from '../utils/types.js';

import {
  loadContractModule,
  witnessesFor,
  type MidnightContractName,
} from './contracts.js';
import {
  findLandedGasPayment,
  payForGasWithLandingCheck,
  type LandedGasPayment,
} from './gas-payment.js';
import { MidnightIndexerClient } from './indexer.js';
import { MidnightProvider } from './provider.js';
import { MidnightReadClient } from './read-client.js';
import { sendWithStaleStateResend } from './stale-state.js';
import { readGasPayments } from './state.js';

// Proving is client-side and public networks expose no proof server, so the
// default is the operator's own local instance.
const DEFAULT_PROOF_SERVER_URL = 'http://127.0.0.1:6300';

const PAY_FOR_GAS_ATTEMPTS = 3;
const PAY_FOR_GAS_RETRY_DELAY_MS = 1000;
// Long enough to outlast normal indexer lag. It cannot prove a payment will
// never land: a broadcast transaction stays valid for the one-hour tx TTL.
const PAY_FOR_GAS_SETTLE_MS_DEFAULT = 180_000;
const PAY_FOR_GAS_POLL_MS = 3000;

// A transfer out or a gas payment that lost to another one changing the
// contract first is built again on the new state, up to this many sends. On a
// network where the loser lands as a failed transaction, each one pays a fee.
const STALE_STATE_SENDS = 4;
// How long the indexer gets to serve the state the call lost to.
const STALE_STATE_SETTLE_MS = 180_000;
const STALE_STATE_POLL_MS = 3000;

// A sync from a saved state that reads nothing further for this long, while
// the indexer answers, puts that state in doubt.
const RESTORED_SYNC_QUIET_MS = 5 * 60_000;

// The part of a landed circuit call this signer reads.
type LandedCall = {
  public: { txId: unknown; blockHeight?: unknown };
  private?: { result?: unknown };
};

type GasPaymentRequest = {
  igpAddress: string;
  messageId: string;
  destinationDomainId: number;
  gasLimit: string | bigint;
  amount: string | bigint;
};

type ContractDeployment = {
  name: MidnightContractName;
  chunked?: boolean;
  buildArgs: (ctx: {
    ownerId: Uint8Array;
    instanceSalt: Uint8Array;
    deployerUnshielded: Uint8Array;
  }) => unknown[];
  log?: (message: string) => void;
};

type DeployedMidnightContract = {
  address: string;
  ownerId: Uint8Array;
  receipts: MidnightTxReceipt[];
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Rejects bad values rather than passing them on: `Number('')` is 0, which
// disables the wait, and `Number('abc')` is NaN, which never hits a deadline.
function payForGasSettleMs(): number {
  const raw = process.env.MIDNIGHT_PAY_FOR_GAS_SETTLE_MS;
  if (raw === undefined || raw.trim() === '') {
    return PAY_FOR_GAS_SETTLE_MS_DEFAULT;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      'MIDNIGHT_PAY_FOR_GAS_SETTLE_MS must be a positive number of ' +
        `milliseconds, got '${raw}'`,
    );
  }
  return parsed;
}

export interface MidnightSignerOptions {
  seedHex: string;
  networkId: string;
  endpoints: WalletEndpoints;
  stateDir: string;
  privateStatePassword: () => string;
}

export class MidnightSigner
  extends MidnightProvider
  implements ISigner<MidnightTransaction, MidnightTxReceipt>
{
  readonly ownerStore: OwnerStateStore;
  private readonly signerAddress: string;
  private walletPromise: Promise<WalletContext> | null = null;
  private walletState?: WalletStateFile;
  // Set once the wallet has synced: only from then on is its state saved.
  private syncedWallet?: WalletContext;
  private readonly providersByContract = new Map<
    MidnightContractName,
    Promise<ContractProviders>
  >();

  protected constructor(
    metadata: ChainMetadataForAltVM,
    client: MidnightReadClient,
    indexer: MidnightIndexerClient,
    private readonly options: MidnightSignerOptions,
  ) {
    super(metadata, client, indexer);
    this.ownerStore = new OwnerStateStore(options.stateDir);
    this.signerAddress = String(
      deriveUnshieldedKeystore(
        options.seedHex,
        options.networkId,
      ).getBech32Address(),
    );
  }

  static async connectWithSigner(
    metadata: ChainMetadataForAltVM,
    privateKey: string,
  ): Promise<MidnightSigner> {
    const seedHex = privateKey.startsWith('0x')
      ? privateKey.slice(2)
      : privateKey;
    if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) {
      throw new Error(
        'Midnight signer key must be a hex-encoded 32-byte wallet seed (64 hex chars)',
      );
    }

    // Addresses and transactions are encoded for one Midnight network, so the
    // wallet and the providers are both built with its id.
    const networkId = (metadata as { midnightNetworkId?: string })
      .midnightNetworkId;
    if (!networkId) {
      throw new Error(
        `chain metadata for ${metadata.name} has no midnightNetworkId — ` +
          `set it to the Midnight network id (e.g. 'preview', or 'undeployed' for a local devnet)`,
      );
    }

    const client = MidnightReadClient.fromMetadata(metadata);
    const endpoints: WalletEndpoints = {
      indexer: client.endpoints.indexerGraphqlUrl,
      indexerWs: client.endpoints.indexerWsUrl,
      node: client.endpoints.nodeUrl,
      proofServer:
        metadata.proofServerUrl ??
        process.env.MIDNIGHT_PROOF_SERVER_URL ??
        DEFAULT_PROOF_SERVER_URL,
    };
    const stateDir = midnightStateDir(metadata.name);
    const privateStatePassword = () => privateStateStorePassword(networkId);

    return new MidnightSigner(
      metadata,
      client,
      new MidnightIndexerClient(client.endpoints.indexerGraphqlUrl),
      { seedHex, networkId, endpoints, stateDir, privateStatePassword },
    );
  }

  getSignerAddress(): string {
    return this.signerAddress;
  }

  supportsTransactionBatching(): boolean {
    return false;
  }

  async transactionToPrintableJson(
    transaction: MidnightTransaction,
  ): Promise<object> {
    return toPrintable(transaction) as object;
  }

  sendAndConfirmTransaction(
    transaction: MidnightTransaction,
  ): Promise<MidnightTxReceipt> {
    return this.withWalletState(() => this.sendAndConfirm(transaction));
  }

  private async sendAndConfirm(
    transaction: MidnightTransaction,
  ): Promise<MidnightTxReceipt> {
    const deployed = await this.joinContract(
      transaction.contract,
      transaction.contractAddress,
    );
    const call = deployed.callTx[transaction.circuit];
    if (!call) {
      throw new Error(
        `circuit ${transaction.circuit} not found on ${transaction.contract} ` +
          `at ${transaction.contractAddress}`,
      );
    }
    const send = (): Promise<LandedCall> =>
      call(...transaction.args).catch(rethrowWithCauses);
    const txData =
      transaction.circuit === 'transferRemote'
        ? await this.resendOnStaleState(
            transaction.circuit,
            transaction.contractAddress,
            send,
          )
        : await send();
    const receipt: MidnightTxReceipt = {
      txId: String(txData.public.txId),
      blockHeight: Number(txData.public.blockHeight ?? 0),
    };

    // transferRemote returns the dispatched messageId as its circuit result.
    // The payForGas follow-up needs it, and core adapters read it off the
    // receipt since there is no dispatch log to parse.
    const result = txData.private?.result;
    if (result instanceof Uint8Array && result.length === 32) {
      receipt.messageId = bytesToHex(result);
      if (transaction.circuit === 'transferRemote') {
        receipt.destinationDomainId = Number(transaction.args[0]);
      }
    }

    if (transaction.payForGas) {
      if (!receipt.messageId) {
        throw new Error(
          `${transaction.circuit} returned no messageId; cannot run the payForGas follow-up`,
        );
      }
      const gas = transaction.payForGas;
      const outcome = await payForGasWithLandingCheck({
        pay: () =>
          this.payGas({
            igpAddress: gas.igpAddress,
            messageId: receipt.messageId!,
            destinationDomainId: gas.destinationDomainId,
            gasLimit: gas.gasLimit,
            amount: gas.amount,
          }),
        findLanded: () =>
          this.awaitLandedGasPayment(
            gas.igpAddress,
            receipt.messageId!,
            BigInt(gas.amount),
          ),
        attempts: PAY_FOR_GAS_ATTEMPTS,
        delayMs: PAY_FOR_GAS_RETRY_DELAY_MS,
        sleep,
      });

      if (outcome.kind === 'paid') {
        receipt.payForGasTxId = outcome.txId;
      } else if (outcome.kind === 'recovered') {
        receipt.payForGasIndex = outcome.index;
      } else {
        // The message is dispatched but unpaid, so a relayer with a payment
        // policy withholds it. payForGas is permissionless and works later.
        const rescue =
          `payForGas(igpAddress: ${gas.igpAddress}, messageId: ${receipt.messageId}, ` +
          `destinationDomainId: ${gas.destinationDomainId}, gasLimit: ${gas.gasLimit}, ` +
          `amount: ${gas.amount})`;
        const cause = errorText(outcome.error);
        const verifyFirst =
          `check IGP ${gas.igpAddress} for a recorded gas payment against ` +
          `messageId ${receipt.messageId} before running ${rescue}, or a ` +
          `payment that landed late is paid twice`;
        throw new Error(
          outcome.absence === 'not-seen'
            ? `message ${receipt.messageId} dispatched (tx ${receipt.txId}) but its gas payment ` +
                `failed and none was seen for it within the settle window — ${verifyFirst}: ${cause}`
            : `message ${receipt.messageId} dispatched (tx ${receipt.txId}) but whether its gas ` +
                `payment landed could not be determined (${errorText(
                  outcome.checkError,
                )}) — ${verifyFirst}: ${cause}`,
        );
      }
    }

    return receipt;
  }

  // Owner calls on night that no Hyperlane config covers. Pausing stops
  // deliveries, transfers out and funding until unpaused; funding moves the
  // signer's NIGHT into the escrow that deliveries pay out of.
  pauseNight(nightAddress: string): Promise<MidnightTxReceipt> {
    return this.callNight(nightAddress, 'pause', []);
  }

  unpauseNight(nightAddress: string): Promise<MidnightTxReceipt> {
    return this.callNight(nightAddress, 'unpause', []);
  }

  fundNight(nightAddress: string, amount: bigint): Promise<MidnightTxReceipt> {
    return this.callNight(nightAddress, 'fund', [amount]);
  }

  private callNight(
    nightAddress: string,
    circuit: string,
    args: unknown[],
  ): Promise<MidnightTxReceipt> {
    return this.sendAndConfirmTransaction({
      contract: 'night',
      contractAddress: nightAddress,
      circuit,
      args,
    });
  }

  // Permissionless gas payment for a message that is already dispatched: the
  // rescue path when the follow-up failed, and the top-up path for a relayer
  // policy that wants more than was first paid.
  payForGas(req: GasPaymentRequest): Promise<MidnightTxReceipt> {
    return this.withWalletState(() => this.payGas(req));
  }

  private async payGas(req: GasPaymentRequest): Promise<MidnightTxReceipt> {
    const messageId = hexToBytes(req.messageId);
    if (messageId.length !== 32) {
      throw new Error(`messageId must be 32 bytes, got ${req.messageId}`);
    }
    const igp = await this.joinContract('igp', req.igpAddress);
    const txData = await this.resendOnStaleState<LandedCall>(
      'payForGas',
      req.igpAddress,
      () =>
        igp.callTx
          .payForGas(
            messageId,
            BigInt(req.destinationDomainId),
            BigInt(req.gasLimit),
            BigInt(req.amount),
          )
          .catch(rethrowWithCauses),
    );
    return {
      txId: String(txData.public.txId),
      blockHeight: Number(txData.public.blockHeight ?? 0),
    };
  }

  private resendOnStaleState<T>(
    circuit: string,
    contractAddress: string,
    send: () => Promise<T>,
  ): Promise<T> {
    return sendWithStaleStateResend({
      send,
      stateMark: () => this.indexer.latestContractTransaction(contractAddress),
      sends: STALE_STATE_SENDS,
      settleMs: STALE_STATE_SETTLE_MS,
      pollMs: STALE_STATE_POLL_MS,
      sleep,
      now: Date.now,
      onResend: (sent, failure) =>
        defaultLog(
          (failure.landed
            ? `${circuit} failed on chain (${failure.reason}): most likely another ` +
              `transaction changed ${contractAddress} first. It moved nothing, and its fee was spent. `
            : `${circuit} was refused (${failure.reason}): another transaction changed ${contractAddress} ` +
              `first, so nothing was spent. `) +
            `Building it again on the new state (send ${sent + 1} of ${STALE_STATE_SENDS}).`,
        ),
    });
  }

  private async readIgpState(
    igpAddress: string,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: unknown }> {
    try {
      const state = await this.requireContractState(igpAddress);
      return { ok: true, data: state.data };
    } catch (error) {
      return { ok: false, error };
    }
  }

  // Whether a failed payForGas attempt landed anyway. It polls because the
  // transaction may still be in flight when the confirmation wait gives up, and
  // only a successful read at the end of the window can report it missing —
  // unknown is not the same as missing.
  private async awaitLandedGasPayment(
    igpAddress: string,
    messageId: string,
    minPayment: bigint,
  ): Promise<LandedGasPayment | undefined> {
    const deadline = Date.now() + payForGasSettleMs();
    let lastError: unknown;
    let readFresh = false;
    for (;;) {
      readFresh = false;
      const read = await this.readIgpState(igpAddress);
      if (read.ok) {
        // Kept outside the read's error handling: a decode failure means the
        // contract layout changed, which no retry fixes.
        const landed = findLandedGasPayment(
          readGasPayments(read.data),
          messageId,
          minPayment,
        );
        if (landed) return landed;
        readFresh = true;
      } else {
        lastError = read.error;
      }
      if (Date.now() >= deadline) break;
      await sleep(PAY_FOR_GAS_POLL_MS);
    }
    if (!readFresh) {
      throw new Error(
        `could not read IGP ${igpAddress} state to check for a landed gas payment: ${errorText(
          lastError,
        )}`,
      );
    }
    return undefined;
  }

  async sendAndConfirmBatchTransactions(
    _transactions: MidnightTransaction[],
  ): Promise<MidnightTxReceipt> {
    throw new Error('MidnightSigner does not support transaction batching');
  }

  // Wallet (mn...) addresses need a synced wallet; the signer has one for
  // its own address. Contract addresses fall through to the read path.
  override async getBalance(req: ReqGetBalance): Promise<bigint> {
    if (req.address === this.signerAddress) {
      return this.withWalletState(async () => {
        const state = await waitForSync(await this.walletContext());
        return state.unshielded.balances[nativeToken().raw] ?? 0n;
      });
    }
    return super.getBalance(req);
  }

  // Fees are paid in DUST, which the NIGHT balance never reflects. Reported in
  // specks: 1 DUST = 10^15 specks.
  async getFeeTokenBalance(req: ReqGetBalance): Promise<ResFeeTokenBalance> {
    if (req.address !== this.signerAddress) {
      throw new Error(
        'DUST balance is only readable for the signer wallet address',
      );
    }
    return this.withWalletState(async () => {
      const state = await waitForSync(await this.walletContext());
      return {
        balance: state.dust.balance(new Date()),
        symbol: 'DUST',
        decimals: 15,
      };
    });
  }

  /**
   * The ZOwnablePK owner id comes from the wallet's shielded coinPublicKey
   * plus the per-contract secretNonce, persisted or generated.
   */
  deployMidnightContract(
    options: ContractDeployment,
  ): Promise<DeployedMidnightContract> {
    return this.withWalletState(() => this.deployContract(options));
  }

  private async deployContract(
    options: ContractDeployment,
  ): Promise<DeployedMidnightContract> {
    const log = options.log ?? defaultLog;
    this.ownerStore.assertPrivate();
    const wallet = await this.walletContext();
    const providers = await this.providersFor(options.name);
    const module = await loadContractModule(options.name);

    const owner = this.ownerStore.getOrCreate(options.name);
    const coinPk = decodeCoinPublicKey(await syncedCoinPublicKeyHex(wallet));
    const ownerId = module.pureCircuits.computeOwnerId(
      userPkEither(coinPk),
      owner.secretNonce,
    );
    const deployerUnshielded = new Uint8Array(
      (await getUnshieldedAddress(wallet)).data,
    );

    const { address, receipts } = await deployContractInstance({
      name: options.name,
      args: options.buildArgs({
        ownerId,
        instanceSalt: owner.instanceSalt,
        deployerUnshielded,
      }),
      secretNonce: owner.secretNonce,
      providers,
      chunked: options.chunked ?? false,
      ownerStore: this.ownerStore,
      log,
    });
    // The agents' `index.from` must be at or before this, and nothing else in
    // the deploy flow surfaces the block.
    const deployBlock = receipts[0]?.blockHeight;
    if (deployBlock) {
      log(`${options.name} deployed at block ${deployBlock}`);
    }
    return { address, ownerId, receipts };
  }

  private walletContext(): Promise<WalletContext> {
    if (!this.walletPromise) {
      this.walletPromise = (async () => {
        const state = await WalletStateFile.open({
          dir: path.join(this.options.stateDir, 'wallet-state'),
          address: this.signerAddress,
          networkId: this.options.networkId,
          indexer: this.options.endpoints.indexer,
          block: (height) => this.indexer.block(height),
          log: defaultLog,
        });
        this.walletState = state;
        const ctx = await this.startWallet(state);
        if (
          state.restored &&
          !(await syncsWhileMoving(ctx, RESTORED_SYNC_QUIET_MS, () =>
            this.indexerAnswers(),
          ))
        ) {
          throw new WalletPartError(
            `the wallet's sync from its saved state read nothing further for ` +
              `${RESTORED_SYNC_QUIET_MS / 1000}s while the indexer answered`,
          );
        }
        await waitForSync(ctx);
        this.syncedWallet = ctx;
        await state.save(() => savedWallet(ctx));
        await this.ensureFeesReady(ctx);
        return ctx;
      })();
    }
    return this.walletPromise;
  }

  private async startWallet(state: WalletStateFile): Promise<WalletContext> {
    const { seedHex, networkId, endpoints } = this.options;
    const saved = state.saved;
    if (saved) {
      try {
        return await createWallet(seedHex, networkId, endpoints, saved);
      } catch (error) {
        state.notUsed(errorText(error));
      }
    }
    return createWallet(seedHex, networkId, endpoints);
  }

  // Every call that uses the wallet runs through this: the wallet's state is
  // saved after it, and after a failure kept or removed by what failed.
  private async withWalletState<T>(work: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await work();
    } catch (error) {
      await this.walletState?.settle(error, this.walletReader(), () =>
        this.indexerAnswers(),
      );
      throw error;
    }
    const read = this.walletReader();
    if (read) await this.walletState?.save(read);
    return result;
  }

  private walletReader(): (() => Promise<SavedWallet>) | undefined {
    const ctx = this.syncedWallet;
    return ctx && (() => savedWallet(ctx));
  }

  private indexerAnswers(): Promise<boolean> {
    return this.indexer.block().then(
      () => true,
      () => false,
    );
  }

  // Registers any unregistered NIGHT UTXOs and waits for enough DUST to cover
  // a fee. An empty wallet fails fast rather than waiting forever.
  private async ensureFeesReady(ctx: WalletContext): Promise<void> {
    const state = await waitForSync(ctx);
    const dust = state.dust.balance(new Date());
    if (dust >= minimumDustSpecks()) return;
    const night = state.unshielded.balances[nativeToken().raw] ?? 0n;
    if (night === 0n) {
      throw new Error(
        `signer wallet ${this.signerAddress} holds no NIGHT — fund it before ` +
          `submitting transactions (fees are paid in DUST generated from NIGHT)`,
      );
    }
    await registerNightForDust(
      ctx,
      indexerPublicDataProvider({
        queryURL: this.options.endpoints.indexer,
        subscriptionURL: this.options.endpoints.indexerWs,
      }),
      defaultLog,
    );
  }

  private providersFor(name: MidnightContractName): Promise<ContractProviders> {
    let cached = this.providersByContract.get(name);
    if (!cached) {
      cached = this.walletContext().then((wallet) =>
        createProviders(wallet, artifactsPathFor(name), {
          networkId: this.options.networkId,
          endpoints: this.options.endpoints,
          privateStateDbPath: this.ownerStore.privateStateStorePath(),
          privateStatePassword: this.options.privateStatePassword,
        }),
      );
      this.providersByContract.set(name, cached);
    }
    return cached;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly joinedContracts = new Map<string, Promise<any>>();

  // Join a deployed contract for proven circuit calls. Private state stored by
  // a local deploy wins over `initialPrivateState`; on a fresh machine the
  // persisted owner-state nonce restores the owner identity.
  private joinContract(
    name: MidnightContractName,
    rawContractAddress: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    // Registry configs carry 0x-prefixed addresses, which the ledger's address
    // parser rejects.
    const contractAddress = rawContractAddress.startsWith('0x')
      ? rawContractAddress.slice(2)
      : rawContractAddress;
    const key = `${name}:${contractAddress}`;
    let cached = this.joinedContracts.get(key);
    if (!cached) {
      cached = (async () => {
        const providers = await this.providersFor(name);
        const module = await loadContractModule(name);
        const secretNonce =
          this.ownerStore.getSecretNonce(name) ?? new Uint8Array(32);
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const compiledContract = (CompiledContract.make as any)(
          name,
          module.Contract,
        ).pipe(
          (CompiledContract.withWitnesses as any)(witnessesFor(name)),
          (CompiledContract.withCompiledFileAssets as any)(
            artifactsPathFor(name),
          ),
        );
        return await (findDeployedContract as any)(providers, {
          compiledContract,
          contractAddress,
          privateStateId: `${name}-state`,
          initialPrivateState: { secretNonce },
        });
        /* eslint-enable @typescript-eslint/no-explicit-any */
      })();
      this.joinedContracts.set(key, cached);
    }
    return cached;
  }

  // The committee signed the update; this wallet only pays its fee.
  submitMaintenanceUpdate(
    contract: MidnightContractName,
    contractAddress: string,
    signed: MaintenanceUpdate,
  ): Promise<MidnightTxReceipt> {
    return this.withWalletState(async () => {
      const finalized = await submitMaintenanceUpdate(
        await this.providersFor(contract),
        contractAddress,
        signed,
      );
      return { txId: finalized.txId, blockHeight: finalized.blockHeight };
    });
  }

  transferOwnership(
    contract: MidnightContractName,
    contractAddress: string,
    newOwnerId: Uint8Array,
  ): Promise<MidnightTxReceipt> {
    return this.sendAndConfirmTransaction({
      contract,
      contractAddress,
      circuit: 'transferOwnership',
      args: [newOwnerId],
    });
  }

  // Who this wallet and state folder act as on a contract's owner check.
  async ownerIdentity(
    contract: MidnightContractName,
  ): Promise<{ coinPublicKey: Uint8Array; secretNonce: Uint8Array } | null> {
    const secretNonce = this.ownerStore.getSecretNonce(contract);
    if (!secretNonce) return null;
    return this.withWalletState(async () => {
      const wallet = await this.walletContext();
      return {
        coinPublicKey: decodeCoinPublicKey(
          await syncedCoinPublicKeyHex(wallet),
        ),
        secretNonce,
      };
    });
  }
}

// Midnight writers need capabilities beyond ISigner, like contract deploys and
// owner state. Same downcast the other protocol SDKs use.
export function requireMidnightSigner(signer: unknown): MidnightSigner {
  if (!(signer instanceof MidnightSigner)) {
    throw new Error(
      'expected a MidnightSigner (created by MidnightProtocolProvider.createSigner)',
    );
  }
  return signer;
}

function toPrintable(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  if (Array.isArray(value)) return value.map(toPrintable);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, toPrintable(v)]),
    );
  }
  return value;
}
