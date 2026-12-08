import { stringify as yamlStringify } from 'yaml';

import { buildArtifact as coreBuildArtifact } from '@hyperlane-xyz/core/buildArtifact.js';
import { createCoreWriter } from '@hyperlane-xyz/deploy-sdk';
import { assertCoreDeployConfig } from '@hyperlane-xyz/midnight-sdk';
import {
  GasAction,
  ProtocolType,
  coreConfigToArtifact,
  coreResultToDeployedAddresses,
} from '@hyperlane-xyz/provider-sdk';
import {
  type ChainAddresses,
  type IRegistry,
  MergedRegistry,
} from '@hyperlane-xyz/registry';
import {
  type ChainName,
  ContractVerifier,
  type CoreConfig,
  type DeployedCoreAddresses,
  EvmCoreModule,
  ExplorerLicenseType,
  altVmChainLookup,
} from '@hyperlane-xyz/sdk';
import { assert, deepEquals, mustGet } from '@hyperlane-xyz/utils';

import { type MultiProtocolSignerManager } from '../context/strategies/signer/MultiProtocolSignerManager.js';
import { type WriteCommandContext } from '../context/types.js';
import { KNOWN_ADDRESSES_DEPLOY_NOTE } from '../context/knownAddresses.js';
import { log, logBlue, logGray, logGreen } from '../logger.js';
import { indentYamlOrJson } from '../utils/files.js';

import { validateCoreConfigForAltVM } from './configValidation.js';
import {
  completeDeploy,
  getBalances,
  runDeployPlanStep,
  runPreflightChecksForChains,
  validateCoreIsmCompatibility,
} from './utils.js';
import { getSubmitterByStrategy } from './warp.js';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';

interface DeployParams {
  context: WriteCommandContext;
  chain: ChainName;
  config: CoreConfig;
  multiProtocolSigner?: MultiProtocolSignerManager;
}

interface ApplyParams extends DeployParams {
  deployedCoreAddresses: DeployedCoreAddresses;
  strategyUrl?: string;
}

/**
 * Executes the core deploy command.
 */
export async function runCoreDeploy(params: DeployParams) {
  const { context, config } = params;
  const chain = params.chain;
  const { registry, multiProvider, apiKeys } = context;

  // Validate ISM compatibility
  validateCoreIsmCompatibility(chain, config, context);
  // Midnight only: the owner and IGP values the deploy would refuse after
  // night is on chain.
  if (multiProvider.getProtocol(chain) === ProtocolType.Midnight) {
    assertCoreDeployConfig(config);
  }

  const deploymentParams: DeployParams = {
    context: { ...context },
    chain,
    config,
  };

  await runDeployPlanStep(deploymentParams);

  await runPreflightChecksForChains({
    ...deploymentParams,
    chains: [chain],
    minGas: GasAction.CORE_DEPLOY_GAS,
  });

  let deployedAddresses: ChainAddresses;
  // The block the agents start indexing from. Nothing can be dispatched
  // before the contracts exist, so the height before the deploy is safe.
  let midnightStartBlock: number | undefined;
  const protocol = multiProvider.getProtocol(chain);
  switch (protocol) {
    case ProtocolType.Tron:
    case ProtocolType.Ethereum:
      {
        const signer = multiProvider.getSigner(chain);

        const userAddress = await signer.getAddress();

        const initialBalances = await getBalances(
          context,
          [chain],
          userAddress,
        );

        const contractVerifier = new ContractVerifier(
          multiProvider,
          apiKeys!,
          coreBuildArtifact,
          ExplorerLicenseType.MIT,
        );

        logBlue('🚀 All systems ready, captain! Beginning deployment...');
        const evmCoreModule = await EvmCoreModule.create({
          chain,
          config,
          multiProvider,
          contractVerifier,
        });

        await completeDeploy(context, 'core', initialBalances, userAddress, [
          chain,
        ]);
        deployedAddresses = evmCoreModule.serialize();
      }
      break;
    default: {
      const signer = mustGet(context.altVmSigners, chain);
      logBlue('🚀 All systems ready, captain! Beginning deployment...');

      const userAddress = signer.getSignerAddress();
      const initialBalances = await getBalances(context, [chain], userAddress);
      if (protocol === ProtocolType.Midnight) {
        midnightStartBlock = await signer.getHeight();
      }

      const validatedConfig = validateCoreConfigForAltVM(
        config,
        chain,
        protocol,
      );
      const chainLookup = altVmChainLookup(multiProvider);
      const metadata = chainLookup.getChainMetadata(chain);

      const coreWriter = createCoreWriter(metadata, chainLookup, signer);
      const coreArtifact = coreConfigToArtifact(validatedConfig, chainLookup);
      const [result] = await coreWriter.create(coreArtifact);

      await completeDeploy(context, 'core', initialBalances, userAddress, [
        chain,
      ]);
      deployedAddresses = coreResultToDeployedAddresses(result);
    }
  }

  await registry.updateChain({
    chainName: chain,
    addresses: deployedAddresses,
  });
  if (
    midnightStartBlock !== undefined &&
    (await recordIndexFrom(registry, chain, midnightStartBlock))
  ) {
    log(`Agents index ${chain} from block ${midnightStartBlock} (index.from)`);
  }

  logGreen('✅ Core contract deployments complete:\n');
  log(indentYamlOrJson(yamlStringify(deployedAddresses, null, 2), 4));
  if (protocol === ProtocolType.Midnight) log(KNOWN_ADDRESSES_DEPLOY_NOTE);
}

/**
 * Writes `index.from` into each registry's own copy of the chain's metadata.
 * The merged copy would carry one registry's fields, such as endpoint URLs
 * with a token in them, into every other registry.
 */
export async function recordIndexFrom(
  registry: IRegistry,
  chain: ChainName,
  from: number,
): Promise<boolean> {
  const registries =
    registry instanceof MergedRegistry ? registry.registries : [registry];
  let recorded = false;
  for (const own of registries) {
    if (own.unimplementedMethods?.has('updateChain')) continue;
    const metadata = await own.getChainMetadata(chain);
    if (!metadata) continue;
    await own.updateChain({
      chainName: chain,
      metadata: { ...metadata, index: { ...metadata.index, from } },
    });
    recorded = true;
  }
  return recorded;
}

export async function runCoreApply(params: ApplyParams) {
  const { context, chain, deployedCoreAddresses, config } = params;
  const { multiProvider } = context;

  const protocol = multiProvider.getProtocol(chain);
  switch (protocol) {
    case ProtocolType.Tron:
    case ProtocolType.Ethereum: {
      const evmCoreModule = new EvmCoreModule(multiProvider, {
        chain,
        config,
        addresses: { ...deployedCoreAddresses },
      });

      const transactions = await evmCoreModule.update(config);

      // Write back addresses if update() deployed new contracts
      const updatedAddresses = evmCoreModule.serialize();
      if (!deepEquals(updatedAddresses, deployedCoreAddresses)) {
        await context.registry.updateChain({
          chainName: chain,
          addresses: updatedAddresses,
        });
      }

      if (transactions.length) {
        logGray('Updating deployed core contracts');
        for (const transaction of transactions) {
          await multiProvider.sendTransaction(
            // Using the provided chain id because there might be remote chain transactions included in the batch
            transaction.chainId ?? chain,
            transaction,
          );
        }

        logGreen(`Core config updated on ${chain}.`);
      } else {
        logGreen(
          `Core config on ${chain} is the same as target. No updates needed.`,
        );
      }
      break;
    }
    default: {
      // Midnight only: night keeps no hook pointer, so a hook config here
      // would deploy a new IGP that nothing uses.
      assert(
        protocol !== ProtocolType.Midnight ||
          typeof config.requiredHook !== 'object',
        `core apply cannot change the IGP on ${chain}: night keeps no hook ` +
          'pointer. Write requiredHook as the zero address, as core read ' +
          'does, and change the IGP with hook apply',
      );

      const signer = mustGet(context.altVmSigners, chain);

      const { submitter } = await getSubmitterByStrategy({
        chain,
        context: params.context,
        strategyUrl: params.strategyUrl,
      });

      const validatedConfig = validateCoreConfigForAltVM(
        config,
        chain,
        protocol,
      );
      const chainLookup = altVmChainLookup(multiProvider);
      const metadata = chainLookup.getChainMetadata(chain);

      const coreWriter = createCoreWriter(metadata, chainLookup, signer);
      const coreArtifact = coreConfigToArtifact(validatedConfig, chainLookup);
      const transactions = await coreWriter.update({
        artifactState: ArtifactState.DEPLOYED,
        config: coreArtifact.config,
        deployed: {
          address: deployedCoreAddresses.mailbox,
        },
      });

      if (transactions.length) {
        logGray('Updating deployed core contracts');

        await submitter.submit(...transactions);

        logGreen(`Core config updated on ${chain}.`);
      } else {
        logGreen(
          `Core config on ${chain} is the same as target. No updates needed.`,
        );
      }
    }
  }
}
