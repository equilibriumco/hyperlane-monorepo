import * as fs from 'node:fs';

import { confirm } from '@inquirer/prompts';

import {
  MIDNIGHT_CONTRACTS,
  type MidnightContractName,
  MidnightProvider,
  committeeUpdate,
  describeMaintenanceUpdate,
  makeMaintenanceKey,
  makeOwnerSecrets,
  midnightStateDir,
  normalizeContractAddress,
  parseCommittee,
  parseMaintenanceSignatures,
  parseMaintenanceUpdate,
  parseOwnerId,
  passesAsOwner,
  prepareCommitteeHandover,
  prepareOwnershipTransfer,
  readMaintenanceKey,
  readyMaintenance,
  requireMidnightSigner,
  sendCommitteeHandover,
  sendMaintenance,
  sendOwnershipTransfer,
  signMaintenanceUpdate,
  verifierKeyUpdate,
} from '@hyperlane-xyz/midnight-sdk';
import { ProtocolType, assert, mustGet } from '@hyperlane-xyz/utils';

import {
  type CommandContext,
  type CommandModuleWithContext,
  type CommandModuleWithWriteContext,
} from '../context/types.js';
import { log, logCommandHeader, logGreen, warnYellow } from '../logger.js';

import {
  addressCommandOption,
  chainCommandOption,
  stringArrayOptionConfig,
} from './options.js';

// Where `core deploy` writes each contract's address in the registry.
const REGISTRY_KEYS: Record<MidnightContractName, string> = {
  night: 'mailbox',
  igp: 'interchainGasPaymaster',
  'validator-announce': 'validatorAnnounce',
};

const chainOption = {
  ...chainCommandOption,
  description: 'The Midnight chain the contracts are deployed on',
  demandOption: true,
};

const contractOptions = {
  chain: chainOption,
  contract: {
    type: 'string',
    choices: MIDNIGHT_CONTRACTS,
    description: 'The contract to act on',
    demandOption: true,
  },
  address: addressCommandOption(
    'Address of the contract. Defaults to its address in the registry',
  ),
} as const;

const committeeDescription =
  'Comma-separated verifying keys as maintenance-key prints them, at least three; any two sign';

function assertMidnight(context: CommandContext, chain: string): void {
  assert(
    context.multiProvider.getProtocol(chain) === ProtocolType.Midnight,
    `${chain} is not a Midnight chain`,
  );
}

async function resolveContract(
  context: CommandContext,
  chain: string,
  contract: MidnightContractName,
  address?: string,
): Promise<string> {
  assertMidnight(context, chain);
  if (address) return normalizeContractAddress(address);
  const key = REGISTRY_KEYS[contract];
  const addresses = (await context.registry.getChainAddresses(chain)) as
    | Record<string, string>
    | undefined;
  const fromRegistry = addresses?.[key];
  assert(
    fromRegistry,
    `No ${key} address for ${chain} in the registry, pass --address`,
  );
  return normalizeContractAddress(fromRegistry);
}

function midnightKey(context: CommandContext): string {
  const key = context.key?.[ProtocolType.Midnight];
  assert(
    key,
    'Pass the Midnight wallet with --key.midnight or HYP_KEY_MIDNIGHT',
  );
  return key;
}

function writeNewFile(file: string, value: unknown): void {
  assert(!fs.existsSync(file), `${file} exists; pass another --out`);
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

async function confirmOrStop(
  context: CommandContext,
  message: string,
): Promise<void> {
  if (context.skipConfirmation) return;
  if (!(await confirm({ message, default: false }))) {
    throw new Error('Stopped, nothing was sent or written');
  }
}

export const maintenanceKey: CommandModuleWithContext<{ out: string }> = {
  command: 'maintenance-key',
  describe:
    'Make a maintenance committee key on this machine and print its verifying key, the part to share. Needs no chain',
  builder: {
    out: {
      type: 'string',
      description: 'File to save the key in, readable by you only',
      demandOption: true,
    },
  },
  handler: async ({ out }) => {
    logCommandHeader('Hyperlane Warp Midnight Maintenance Key');
    const verifyingKey = makeMaintenanceKey(out);
    logGreen(
      `Key saved in ${out}. Keep it here; share only its verifying key:`,
    );
    log(verifyingKey);
    process.exit(0);
  },
};

export const ownerKey: CommandModuleWithContext<{ chain: string }> = {
  command: 'owner-key',
  describe:
    "Make owner secrets for this wallet and print each contract's owner id, to transfer ownership to. Needs no chain access",
  builder: { chain: chainOption },
  handler: async ({ context, chain }) => {
    logCommandHeader('Hyperlane Warp Midnight Owner Key');
    assertMidnight(context, chain);
    const stateDir = midnightStateDir(context.chainMetadata[chain].name);
    const { ownerIds } = await makeOwnerSecrets(stateDir, midnightKey(context));
    logGreen(
      `Owner secrets saved in ${stateDir}. With this wallet's key, the owner commands act as owner from there once ownership is transferred.`,
    );
    warnYellow(
      'Whoever holds owner-state.json in that folder is the owner then, from any wallet: keep it like a private key and back it up offline.',
    );
    for (const contract of MIDNIGHT_CONTRACTS) {
      log(`${contract} owner id: ${ownerIds[contract]}`);
    }
    process.exit(0);
  },
};

export const ownerCheck: CommandModuleWithContext<{
  chain: string;
  contract: MidnightContractName;
  address?: string;
}> = {
  command: 'owner-check',
  describe:
    "Check that this wallet and state folder pass a contract's owner check. Sends nothing",
  builder: contractOptions,
  handler: async ({ context, chain, contract, address }) => {
    logCommandHeader('Hyperlane Warp Midnight Owner Check');
    const target = await resolveContract(context, chain, contract, address);
    const provider = mustGet(context.altVmProviders, chain);
    assert(
      provider instanceof MidnightProvider,
      `Expected a Midnight provider for chain ${chain}`,
    );
    const stateDir = midnightStateDir(context.chainMetadata[chain].name);
    const owner = await passesAsOwner(
      provider,
      contract,
      target,
      stateDir,
      midnightKey(context),
    );
    assert(
      owner,
      `This wallet and ${stateDir} do not pass the owner check of ${contract} at ${target}`,
    );
    logGreen(
      `This wallet and ${stateDir} pass the owner check of ${contract} at ${target}`,
    );
    process.exit(0);
  },
};

export const replaceCommittee: CommandModuleWithWriteContext<{
  chain: string;
  update: string;
  signatures: string[];
}> = {
  command: 'replace-committee',
  describe:
    "Hand a contract's maintenance committee from the keys this state folder holds to the keys in a maintenance-update --committee file, once each of them signed it",
  builder: {
    chain: chainOption,
    update: {
      type: 'string',
      description: 'The update file maintenance-update --committee wrote',
      demandOption: true,
    },
    signatures: stringArrayOptionConfig({
      description:
        'The signature files of every key of the new committee, which show the keys are held',
      demandOption: true,
    }),
  },
  handler: async ({ context, chain, update: updateFile, signatures }) => {
    logCommandHeader('Hyperlane Warp Midnight Replace Committee');
    assertMidnight(context, chain);
    const update = parseMaintenanceUpdate(
      fs.readFileSync(updateFile, 'utf-8'),
      updateFile,
    );
    const files = signatures.map((file) =>
      parseMaintenanceSignatures(fs.readFileSync(file, 'utf-8'), file),
    );
    const signer = requireMidnightSigner(mustGet(context.altVmSigners, chain));
    const prepared = await prepareCommitteeHandover(signer, update, files);
    describeMaintenanceUpdate(update).forEach((line) => log(line));
    log(
      `signed by ${prepared.signatures.map((file) => file.signer).join(', ')}`,
    );
    await confirmOrStop(
      context,
      `Replace the committee of ${update.contract}? The keys this state folder holds sign for nothing afterwards`,
    );
    const authority = await sendCommitteeHandover(signer, prepared, log);
    logGreen(
      `${update.contract} at ${update.address}: the chain holds the new committee, ${authority.threshold} of ${authority.committee.length} to sign`,
    );
    process.exit(0);
  },
};

export const maintenanceUpdate: CommandModuleWithContext<{
  chain: string;
  contract: MidnightContractName;
  address?: string;
  committee?: string;
  verifierKeys?: string;
  out: string;
}> = {
  command: 'maintenance-update',
  describe:
    'Build a maintenance update for the committee to sign: a new committee, which each of its keys signs too, or the verifier keys of a compiled contracts tree',
  builder: {
    ...contractOptions,
    committee: {
      type: 'string',
      description: `Replace the committee. ${committeeDescription}`,
      conflicts: 'verifier-keys',
    },
    'verifier-keys': {
      type: 'string',
      description:
        'Give the contract the verifier keys of this compiled contracts tree (the folder HYPERLANE_MIDNIGHT_CONTRACTS points at), removing the ones it lacks',
    },
    out: {
      type: 'string',
      description: 'File to write the update to. It holds nothing secret',
      demandOption: true,
    },
  },
  handler: async ({
    context,
    chain,
    contract,
    address,
    committee,
    verifierKeys,
    out,
  }) => {
    logCommandHeader('Hyperlane Warp Midnight Maintenance Update');
    assert(
      !!committee !== !!verifierKeys,
      'Pass one of --committee and --verifier-keys',
    );
    const target = await resolveContract(context, chain, contract, address);
    const provider = mustGet(context.altVmProviders, chain);
    assert(
      provider instanceof MidnightProvider,
      `Expected a Midnight provider for chain ${chain}`,
    );
    const update = committee
      ? await committeeUpdate(
          provider,
          contract,
          target,
          parseCommittee(committee, '--committee'),
        )
      : await verifierKeyUpdate(provider, contract, target, verifierKeys!);
    if (!update) {
      logGreen(
        `${contract} at ${target} holds exactly the verifier keys of ${verifierKeys}; nothing to update`,
      );
      process.exit(0);
    }
    describeMaintenanceUpdate(update).forEach((line) => log(line));
    writeNewFile(out, update);
    logGreen(
      committee
        ? `Update written to ${out}. Every key of the new committee signs it with maintenance-sign, to show it is held. The deploy host then sends it with replace-committee; otherwise two current members sign it too and anyone sends it with maintenance-submit.`
        : `Update written to ${out}. Each committee member signs it with maintenance-sign.`,
    );
    process.exit(0);
  },
};

export const maintenanceSign: CommandModuleWithContext<{
  update: string;
  keyFile: string;
  out: string;
}> = {
  command: 'maintenance-sign',
  describe:
    'Sign a maintenance update with your committee key file: as a member of the committee, or as a key the update brings into it, which shows you hold that key. Needs no chain',
  builder: {
    update: {
      type: 'string',
      description: 'The update file to sign',
      demandOption: true,
    },
    'key-file': {
      type: 'string',
      description: 'Your committee key file, as maintenance-key made it',
      demandOption: true,
    },
    out: {
      type: 'string',
      description: 'File to write your signatures to. It holds nothing secret',
      demandOption: true,
    },
  },
  handler: async ({ context, update: updateFile, keyFile, out }) => {
    logCommandHeader('Hyperlane Warp Midnight Maintenance Sign');
    const update = parseMaintenanceUpdate(
      fs.readFileSync(updateFile, 'utf-8'),
      updateFile,
    );
    const signatures = signMaintenanceUpdate(
      update,
      readMaintenanceKey(keyFile),
    );
    describeMaintenanceUpdate(update).forEach((line) => log(line));
    await confirmOrStop(context, `Sign this update as ${signatures.signer}?`);
    writeNewFile(out, signatures);
    logGreen(
      `Signed as ${signatures.signer}. Send ${out} to whoever submits the update.`,
    );
    process.exit(0);
  },
};

export const maintenanceSubmit: CommandModuleWithWriteContext<{
  chain: string;
  update: string;
  signatures: string[];
}> = {
  command: 'maintenance-submit',
  describe:
    'Send a maintenance update the committee signed. Any wallet with DUST pays its fee',
  builder: {
    chain: chainOption,
    update: {
      type: 'string',
      description: 'The update file',
      demandOption: true,
    },
    signatures: stringArrayOptionConfig({
      description:
        "The signature files sent back: two committee members', and every new key's when the update replaces the committee",
      demandOption: true,
    }),
  },
  handler: async ({ context, chain, update: updateFile, signatures }) => {
    logCommandHeader('Hyperlane Warp Midnight Maintenance Submit');
    assertMidnight(context, chain);
    const update = parseMaintenanceUpdate(
      fs.readFileSync(updateFile, 'utf-8'),
      updateFile,
    );
    const files = signatures.map((file) =>
      parseMaintenanceSignatures(fs.readFileSync(file, 'utf-8'), file),
    );
    const signer = requireMidnightSigner(mustGet(context.altVmSigners, chain));
    const signed = await readyMaintenance(signer, update, files);
    describeMaintenanceUpdate(update).forEach((line) => log(line));
    log(`signed by ${files.map((file) => file.signer).join(', ')}`);
    await confirmOrStop(context, 'Send this update?');
    await sendMaintenance(signer, update, signed, log);
    logGreen(
      `${update.contract} at ${update.address}: the chain holds what the update leaves`,
    );
    process.exit(0);
  },
};

export const transferOwnership: CommandModuleWithWriteContext<{
  chain: string;
  contract: MidnightContractName;
  address?: string;
  to: string;
}> = {
  command: 'transfer-ownership',
  describe:
    "Move a contract's ownership from this wallet and state folder to the owner id owner-key printed for the new owner",
  builder: {
    ...contractOptions,
    to: {
      type: 'string',
      description: 'The new owner id: 32 bytes of hex',
      demandOption: true,
    },
  },
  handler: async ({ context, chain, contract, address, to }) => {
    logCommandHeader('Hyperlane Warp Midnight Transfer Ownership');
    const target = await resolveContract(context, chain, contract, address);
    const newOwnerId = parseOwnerId(to);
    const signer = requireMidnightSigner(mustGet(context.altVmSigners, chain));
    const { ownerId, commitment } = await prepareOwnershipTransfer(
      signer,
      contract,
      target,
      newOwnerId,
    );
    log(`${contract} at ${target}`);
    log(`  current owner id (this wallet and state folder): ${ownerId}`);
    log(`  owner commitment on chain: ${commitment}`);
    log(`  new owner id: 0x${Buffer.from(newOwnerId).toString('hex')}`);
    warnYellow(
      'Afterwards, whoever holds the owner-state.json that owner-key saved with the new owner id is the owner, from any wallet.',
    );
    await confirmOrStop(context, `Transfer the ownership of ${contract}?`);
    const { txId, commitment: after } = await sendOwnershipTransfer(
      signer,
      contract,
      target,
      newOwnerId,
    );
    logGreen(
      `${contract}'s ownership moved in tx ${txId}; the owner commitment is now ${after} and this state folder no longer passes as owner`,
    );
    process.exit(0);
  },
};
