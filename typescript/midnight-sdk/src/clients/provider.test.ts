import { expect } from 'chai';

import { ProtocolType } from '@hyperlane-xyz/utils';

import {
  MidnightProvider,
  type ReqMidnightRemoteTransfer,
} from './provider.js';

const EVM_RECIPIENT = '00'.repeat(12) + '11'.repeat(20);
// A real address with the 12 bytes above it filled in, as a buggy integration
// might pass it.
const HIGH_BYTES = 'ff'.repeat(12) + '11'.repeat(20);
const NOT_EVM = /is not an EVM address/;

// Neither address is dialled: the request names its gas limit, so the builder
// reads nothing.
const provider = MidnightProvider.fromMetadata({
  name: 'midnighttest',
  protocol: ProtocolType.Midnight,
  chainId: 7777,
  domainId: 7777,
  rpcUrls: [{ http: 'http://localhost:9944' }],
  gatewayUrls: [{ http: 'http://localhost:8088/api/v4/graphql' }],
});

function transfer(over: Partial<ReqMidnightRemoteTransfer> = {}) {
  return provider.getRemoteTransferTransaction({
    signer: 'sender',
    tokenAddress: 'ab'.repeat(32),
    destinationDomainId: 11155111,
    destinationProtocol: ProtocolType.Ethereum,
    recipient: EVM_RECIPIENT,
    amount: '1',
    gasLimit: '200000',
    maxFee: { denom: 'night', amount: '1' },
    customHookAddress: 'cd'.repeat(32),
    ...over,
  });
}

async function refusal(over: Partial<ReqMidnightRemoteTransfer>) {
  try {
    await transfer(over);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

describe('MidnightProvider.getRemoteTransferTransaction', () => {
  it('builds a transfer to an EVM address', async () => {
    const tx = await transfer();
    expect(tx.circuit).to.equal('transferRemote');
    expect(tx.args?.[1]).to.deep.equal(
      Uint8Array.from(Buffer.from(EVM_RECIPIENT, 'hex')),
    );
  });

  it('refuses a recipient an EVM destination cannot mint to', async () => {
    for (const destinationProtocol of [
      ProtocolType.Ethereum,
      ProtocolType.Tron,
    ]) {
      expect(
        await refusal({ destinationProtocol, recipient: HIGH_BYTES }),
      ).to.match(NOT_EVM);
      expect(
        await refusal({ destinationProtocol, recipient: `0x${HIGH_BYTES}` }),
      ).to.match(NOT_EVM);
      // One byte above the address is enough.
      expect(
        await refusal({
          destinationProtocol,
          recipient: '00'.repeat(11) + '01' + '11'.repeat(20),
        }),
      ).to.match(NOT_EVM);
    }
  });

  it('refuses an all-zero recipient and one that is not 32 bytes', async () => {
    for (const destinationProtocol of [
      ProtocolType.Ethereum,
      ProtocolType.Midnight,
    ]) {
      expect(
        await refusal({ destinationProtocol, recipient: '00'.repeat(32) }),
      ).to.equal('recipient must not be all zero');
      expect(
        await refusal({ destinationProtocol, recipient: '11'.repeat(20) }),
      ).to.match(/recipient must be 32 bytes/);
    }
  });

  it('takes any 32 bytes toward a chain that is not EVM', async () => {
    for (const destinationProtocol of [
      ProtocolType.Midnight,
      ProtocolType.Sealevel,
    ]) {
      const tx = await transfer({ destinationProtocol, recipient: HIGH_BYTES });
      expect(tx.args?.[1]).to.deep.equal(
        Uint8Array.from(Buffer.from(HIGH_BYTES, 'hex')),
      );
    }
  });

  // A caller that leaves the kind out, misspells it or says unknown would
  // otherwise get no EVM check at all.
  it('refuses to build without the kind of chain the transfer goes to', async () => {
    for (const destinationProtocol of [
      undefined,
      '',
      'evm',
      'Ethereum',
      ProtocolType.Unknown,
    ]) {
      expect(
        await refusal({
          destinationProtocol: destinationProtocol as ProtocolType,
          recipient: HIGH_BYTES,
        }),
      ).to.match(/destinationProtocol must say what kind of chain/);
    }
  });
});
