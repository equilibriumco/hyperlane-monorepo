# Hyperlane Midnight SDK

The Hyperlane Midnight SDK is a fully typed TypeScript SDK for the [Midnight Implementation](https://github.com/equilibriumco/hyperlane-midnight).
It can be used as a standalone SDK for frontend or in backend applications which want to connect to a Midnight chain which has the Hyperlane contracts deployed.

## Install

```bash
# Install with NPM
npm install @hyperlane-xyz/midnight-sdk

# Or with pnpm
pnpm add @hyperlane-xyz/midnight-sdk
```

## Usage

```ts
import { MidnightProvider, MidnightSigner } from '@hyperlane-xyz/midnight-sdk';
import {
  ChainMetadataForAltVM,
  ProtocolType,
} from '@hyperlane-xyz/provider-sdk';

const metadata: ChainMetadataForAltVM = {
  name: 'midnight',
  protocol: ProtocolType.Midnight,
  chainId: 1234,
  domainId: 1234,
  // rpcUrls point at the node: this is the submit path.
  rpcUrls: [{ http: 'http://localhost:9944' }],
  // gatewayUrls carry the indexer GraphQL endpoint: this is the read path for
  // all chain state. Both are required.
  gatewayUrls: [{ http: 'http://localhost:8088/api/v3/graphql' }],
  // Required. Signing throws without it.
  midnightNetworkId: 'undeployed',
};

const signer = await MidnightSigner.connectWithSigner(metadata, SEED);

const mailbox = await signer.getMailbox({ mailboxAddress });

// performing queries without signer
const provider = await MidnightProvider.connect(metadata);

const mailbox = await provider.getMailbox({ mailboxAddress });
```

Two things differ from the other AltVM SDKs and are worth knowing first:

- **State reads go through the indexer, not the node.** `gatewayUrls` is not
  optional; a chain entry carrying only `rpcUrls` cannot answer a read.
- **`warp deploy` does not create the Midnight side of a route.** Midnight has
  no cross-contract calls, so the token logic lives inside the core contract
  and the route is created by `core deploy`. A warp deploy targets the
  counterpart chain and references the Midnight end as a `foreignDeployment`.
  Before they send anything, `warp deploy` and `warp apply` read night's
  decimals and scale on chain, and stop when a token of the route would turn
  amounts into other message amounts than night: a token that exists is read
  on chain too, one still to be deployed is taken from the config.

## Core config

The night contract is its own ISM and holds one validator set per origin
chain: a message is checked against the validators of the chain it came from,
and an origin with no set delivers nothing. The config writes that as a
`domainRoutingIsm` with one `messageIdMultisigIsm` per origin chain:

```yaml
defaultIsm:
  type: domainRoutingIsm
  owner: '0x0000000000000000000000000000000000000000000000000000000000000000'
  domains:
    sepolia:
      type: messageIdMultisigIsm
      validators: ['0x...'] # the validators' eth addresses
      validatorPubkeys: ['0x...'] # their 64-byte secp256k1 keys, same order
      threshold: 1
```

A `defaultIsm` written as one `messageIdMultisigIsm`, or as the address of
another ISM, is refused by `core deploy` and `core apply`.

`core deploy` passes one origin's validators (the lowest domain id), the
chain's `nativeToken.decimals` and one Midnight-only field to the night
contract's constructor, then sets every other origin's validators through the
owner, one transaction each. The decimals are fixed for good, so a chain
whose `nativeToken.decimals` is not NIGHT's 6 is refused before anything is
deployed; `core apply` changes the validator sets and the field below. See
`typescript/cli/examples/midnight/core-config.yaml` for a full example.

- **defaultIsm.domains**: `core apply` replaces the set of an origin whose
  validators or threshold differ, sets an origin that is new, and removes the
  set of an origin that is on chain but not in the config. An origin the
  registry does not know counts as not in the config, and a config that leaves
  no origin is refused. Every origin needs its `validatorPubkeys`, and a set
  holds at most as many validators as the contract has slots (its
  `maxValidators()`). `core read` reports one entry per origin, each with
  night's address.
- **owner**: write the zero value, which keeps ownership with the deployer;
  `core read` reports night's owner commitment, which is accepted too. Any
  other value is refused, by `core deploy` before it sends anything and by
  `core apply`, `warp apply` and `hook apply`, for night and the IGP alike:
  the chain holds a commitment that changes with every ownership transfer, and
  a value here would be taken as a new owner id, which most likely nobody can
  act as. To hand a contract to a new owner, see
  [Committee and owner keys](#committee-and-owner-keys).
- **defaultIsm.owner**: the ISM has no owner of its own, night's owner sets
  the validators. Write the zero address; `core read` reports night's owner,
  which is accepted too. Any other value is refused.
- **maxTransferAmount**: per-transfer limit in local NIGHT units, as a decimal
  string or number. `0` means no limit. `core deploy` refuses a config without
  it before it sends anything, and so does a night deploy made through this
  package without the CLI, so no night is deployed unlimited by omission. With
  a different value, `core apply` changes it through night's owner-only
  setter; left out of the config there, the deployed limit stays as it is.
  `core read` reports it as a decimal string.
- **requiredHook**: an `interchainGasPaymaster` block here is the IGP that
  `core deploy` deploys beside night. A gas price or exchange rate of zero, or
  above 2^64 - 1, is refused before anything is deployed, and so are values
  that price a delivery of 100,000 gas and its overhead under 0.000001 or over
  10,000 NIGHT, a rate at the wrong scale. The deploy prints the price a
  delivery costs at the values it sets. `hook apply` does the same. night
  keeps no hook pointer, so `core
read` reports the zero address, and `core apply` refuses the block, which
  would deploy a new IGP that nothing uses. The IGP changes through `hook
apply`.

## Warp send recipients

`warp send` checks the recipient against the destination before anything is
sent. A transfer to a recipient of the wrong kind is NIGHT nobody receives:
night pays an inbound transfer to the recipient bytes as a user address, the
EVM router mints an outbound one to the last 20 bytes, and neither refunds.

- **To Midnight**: give the recipient in the wallet's unshielded address form
  (`mn_addr...`, `mn_addr_undeployed...` on a local devnet), which names a user
  address and nothing else. Raw 32-byte hex is refused, and so is an address
  for another network than the destination's `midnightNetworkId`, when the
  chain metadata names one. Contract addresses in registries and configs stay
  hex. The address form is read only toward a Midnight destination; other
  routes treat it as an unknown address, as upstream does.
- **From Midnight**: an EVM destination takes a 20-byte address. The zero
  address, and 32 bytes whose first 12 are not zero, are refused.

The SDK applies the same rules in `WarpCore.validateRecipient`, so a transfer
built without the CLI gets them too. The Midnight token adapter applies the EVM
rules as well, and also takes the 32-byte zero-padded form of an EVM address,
which `WarpCore.validateRecipient` refuses.

The transaction builder, `getRemoteTransferTransaction` in this package, takes
the recipient as 32 bytes and refuses an all-zero one on every route. A domain
number does not say what kind of address the destination takes, so the caller
names the destination's protocol in `destinationProtocol`, and the builder
refuses to build without it. Toward an EVM chain it refuses 32 bytes whose
first 12 are not zero. The token adapter passes the protocol from the chain
metadata, and `unknown` for a destination it has no metadata for, which gets
only the rules of every route.

## Transfers out at the same time

A transfer out of Midnight reads night's message counter, and its gas payment
the IGP's payment counter. When two senders build on the same state, only one
goes through. How the other one ends depends on the chain's limits.

On a local devnet with raised limits the call fits the part of a transaction
the node runs before taking it. When the first is already in a block, the
node refuses the second on submit with `Custom error: 104`. It never left the
node, so it spent no NIGHT and no fee.

On preview the call does not fit that part. It rides in the part that can
fail after the fee is taken, and the node does not run that part first. The
second transaction lands and the chain records it as failed: its fee is spent,
and the call and the NIGHT sent with it move nothing.

The SDK, and so `warp send`, builds a transfer or gas payment that ended
either way again once the indexer serves the new state, and sends it again,
up to four sends in all. Each resend is a new proof, and on preview a new
fee, and prints one of these lines:

```text
midnight: transferRemote was refused (Invalid Transaction: Custom error: 104): another transaction changed <night> first, so nothing was spent. Building it again on the new state (send 2 of 4).
midnight: transferRemote failed on chain (recorded on chain as FailFallible, transaction <id>): most likely another transaction changed <night> first. It moved nothing, and its fee was spent. Building it again on the new state (send 2 of 4).
```

If the fourth send ends the same way, or the indexer serves no newer state of
the contract three minutes after a send failed, the send stops with that
send's error.

When both were waiting in the node's pool on raised limits, the node drops one
with `TransactionInvalidError` and no reason. Other nodes may already have it,
and a fork can still put it in a block, so the SDK does not send it again:
check that it did not land before sending it again. On preview two sent in the
same moment both land in one block, and the one recorded as failed is sent
again like any other. A gas payment that follows a transfer still gets the
SDK's usual retry, which first checks whether a payment landed.

## Pause and fund

Three owner calls on night have no field in a Hyperlane config, so they are
commands of their own:

```sh
hyperlane warp midnight fund --chain midnight --amount 1000000 # micro-NIGHT
hyperlane warp midnight pause --chain midnight
hyperlane warp midnight unpause --chain midnight
hyperlane warp midnight status --chain midnight
```

- **fund** moves NIGHT from the owner's wallet into night's escrow, which
  every transfer into Midnight is paid out of.
- **pause** stops transfers in both directions and funding until **unpause**.
- **status** shows whether night is paused and what its escrow holds. It is
  the only one that needs no key.

They act on the chain's `mailbox` from the registry, or on `--address`. The
writes are owner calls, so they need the owner's key and its
`MIDNIGHT_STATE_DIR`.

## Wallet state between commands

Every command that signs for Midnight first syncs the signer's wallet, then
proves and sends. A sync from the start of the chain grows with the chain and
soon takes far longer than the proof and the send, so the signer saves the
wallet's synced state and the next command syncs only what is new.

The state is saved in `MIDNIGHT_STATE_DIR/wallet-state/<address>.json`, one
file per wallet and network, readable by your user only. It is saved once,
right after the wallet has synced and before the command builds or pays for
anything. That way it never holds DUST booked for a send that may never land,
which a wallet started from the file would keep booked for hours. It holds the
wallet's public keys, coins, DUST and how far it has read, never its seed or
secret keys.

A command starts from the file only when it was saved for the same network
and indexer, the indexer still has the block it was saved at, and it holds
the keys of the wallet the command signs with. Otherwise the command prints
why in one line and syncs from the start of the chain, as it would without
the file. Either way the wallet syncs to the newest block before the command
goes on.

When a command that started from the file fails, the file is removed if the
failure was in the wallet's own part, where a sync from the start of the
chain may help:

- the node refused the wallet's coins or DUST (`Custom error: 170`, `195` or
  `196`)
- the wallet could not balance the transaction, could not register its NIGHT
  for DUST, or did not sync its registration within five minutes, while the
  indexer answered
- its sync from the file read nothing further for five minutes, while the
  indexer answered and was not what held the sync back

Every other failure keeps the file as it was: a contract's refusal, a failed
proof, an unreachable node or indexer, a transaction recorded as failed, too
little NIGHT or DUST. The command prints which it did. Delete the file to make
the next command sync from the start of the chain.

Two commands can run at the same time with the same wallet. A command saves
only while the file still holds what it read there, so it never writes over a
newer save by the other one. Once one of them removes the file, the other
cannot write it back, so a state a failure put in doubt does not return.

## Committee and owner keys

Every deploy leaves two kinds of keys on its host: the three maintenance
committee keys it samples, two of which sign any change to a contract's
verifier keys or committee, and the owner secret the owner calls need, both in
`MIDNIGHT_STATE_DIR`. These commands move them to the people who hold them, so
the host keeps neither:

```sh
# each committee member, on their own machine
hyperlane warp midnight maintenance-key --out ~/midnight-maintenance.json
# the new owner, with the wallet they will run the owner commands with
hyperlane warp midnight owner-key --chain midnight
# the deploy host, once per contract: the update that hands the committee over
hyperlane warp midnight maintenance-update --chain midnight --contract night \
  --committee schnorr:...,schnorr:...,schnorr:... --out handover-night.json
# each committee member signs that file, to show they hold their key
hyperlane warp midnight maintenance-sign --update handover-night.json \
  --key-file ~/midnight-maintenance.json --out handover-night-a.json
# the deploy host, with every member's file
hyperlane warp midnight replace-committee --chain midnight --update handover-night.json \
  --signatures handover-night-a.json handover-night-b.json handover-night-c.json
hyperlane warp midnight transfer-ownership --chain midnight --contract night --to 0x...
# the new owner, to see that it took
hyperlane warp midnight owner-check --chain midnight --contract night
```

- **maintenance-key** saves a new key in a file readable by its owner only,
  never over an existing one, and prints its verifying key, the one part to
  share. It needs no chain.
- **owner-key** saves an owner secret for each contract in
  `MIDNIGHT_STATE_DIR` (default `~/.hyperlane-midnight/<chain>`), refuses a
  folder that holds owner state already, and prints each contract's owner id.
  The id is made from that secret and the coin public key of the
  `--key.midnight` wallet. That key is public, part of the wallet's shielded
  address, so whoever holds the folder's `owner-state.json` is the owner
  afterwards: keep it like a private key and back it up offline. It reads
  nothing from the chain.
- **replace-committee** sends the update `maintenance-update --committee`
  built for one contract (`night`, `igp` or `validator-announce`), signed with
  the keys the deploy saved. A wrong key would land all the same, as the chain
  checks only that a key decodes, and two of them leave the contract with no
  committee that can sign. So `--signatures` takes the file each new member's
  `maintenance-sign` wrote, and nothing is sent until every new key has
  signed. It refuses a key of the committee it replaces, reads the new
  committee back and then drops the saved keys.
- **transfer-ownership** checks that this wallet and folder are the owner and
  that the new id is neither zero nor their own, prints both, and after the
  transfer checks that the folder no longer passes as owner. Nothing can check
  that the id is the new owner's: one nobody holds the secret for leaves the
  contract without an owner for good, so compare it with what `owner-key`
  printed.
- **owner-check** runs the contract's owner check with this wallet and folder,
  locally, and sends nothing.

The owner calls (`pause`, `unpause`, `fund`, `core apply`, `hook apply`) then
work from the new owner's wallet and folder. They act on the registry's
address of each contract (`mailbox`, `interchainGasPaymaster`,
`validatorAnnounce`), or on `--address`.

Once the committee is held apart, a maintenance update goes through files that
hold nothing secret:

```sh
# anyone, against the chain
hyperlane warp midnight maintenance-update --chain midnight --contract night \
  --verifier-keys "$HYPERLANE_MIDNIGHT_CONTRACTS" --out update.json
# each member, on their own machine
hyperlane warp midnight maintenance-sign --update update.json \
  --key-file ~/midnight-maintenance.json --out signed-a.json
# anyone with DUST, once two members signed
hyperlane warp midnight maintenance-submit --chain midnight --update update.json \
  --signatures signed-a.json signed-b.json
```

- **maintenance-update** writes the committee and counter the chain holds, the
  changes, and for each update the bytes a member signs: the ledger's
  maintenance update envelope over the contract address, the changes and the
  counter. `--committee` replaces the committee, at least three keys with two
  to sign. Every key of the new committee signs that update too, a kept key
  included, to show its holder has it. `--verifier-keys` gives the contract
  the verifier keys of a compiled tree, removing the ones it lacks, in as many
  updates as the keys need, each at the next counter.
- **maintenance-sign** builds the bytes to sign again from the changes and
  refuses a file where they differ, shows what the update changes and signs
  every update in it with a member's key, or with a key the update brings
  into the committee. Any other key is refused.
- **maintenance-submit** checks each signature against its update, refuses
  fewer than two members' signatures, a new committee whose keys have not all
  signed, or a committee or counter the chain no longer holds, sends the
  updates in order and reads the contract back. The chain counts only the
  members' signatures, so only those are sent.

## Registry

The CLI's default registry is upstream's, which has no Midnight chain, so pass
`--registry` with a checkout of
[equilibriumco/hyperlane-registry](https://github.com/equilibriumco/hyperlane-registry)
at the commit the deployment guide pins. Move the pin when the registry's
`midnight` branch changes.

The addresses a registry serves can also be checked against a known-good list
from the contracts repo's `deployments/` folder. Only registries and configs
with a Midnight chain are checked, so nothing changes for other chains:

- **HYPERLANE_KNOWN_ADDRESSES=\<path>**: read by the CLI on every command
  except the deploys, once a registry that serves a Midnight chain is loaded.
  The core addresses of the two chains the file names, the route's token on
  each and the remote token's ISM must match one deployment entry (a `null`
  field in the entry is skipped), or the command stops with
  `registry address check failed: ...`. Unset, the command stops the same way
  when the registry serves a Midnight chain on any network but a local devnet
  (`midnightNetworkId: undeployed`); on a local devnet it warns once that the
  addresses were not checked. A file written for another Midnight chain than
  one the registry serves stops the command too, since that chain's addresses
  would go unchecked.
- **knownAddresses** (`HYP_KNOWNADDRESSES=\<path>`): the same check in the
  relayer and the validator at startup, on the core addresses of those chains
  in the config the agent will actually use. The matching entry records
  `midnightDeployBlock`, the block night was deployed in, and
  `remoteDeployBlock`, the block the route's token on the other chain was
  deployed in. An agent stops when its `index.from` for either chain is
  later: it would never see a transfer made before it. An agent with a
  Midnight chain off a local devnet also stops when the entry lacks the block
  of a chain it loads; one that loads only the other chain checks that block
  only when the entry records it. Unset, an agent with a Midnight chain does
  not start, unless the chain's `midnightNetworkId` is `undeployed`, a local
  devnet: there it warns that the addresses were not checked. A Midnight chain
  off the devnet must also be the one the list names. The scraper does not
  check.
- **The route, at start**: with a list, the relayer reads night's decimals and
  the remote token's decimals and scale, and stops when night's own decimals
  are not NIGHT's 6, or when 10^decimals x scale differs, the rule
  `warp deploy` and `warp apply` check. It also reads each IGP's rates for the
  other chain, and stops when a delivery of 100,000 gas and its overhead costs
  under 0.000001 or over 10,000 of the token it is paid in. A read of the
  Midnight indexer that gets no answer within a minute stops it too. Each stop
  starts with `route check failed`.
- **deliveryGas**: with `onChainFeeQuoting` in its `gasPaymentEnforcement`, the
  relayer does not start while a Midnight chain it delivers to has no
  `deliveryGas`: the figure would be zero and a message would pass whatever it
  paid.

`core deploy` and `warp deploy` create new addresses, so they do not check;
after a Midnight deploy, add the addresses to the known list from the deploy
record, not from the registry.

## Environment variables

Submitting a transaction on Midnight means generating a zero-knowledge proof
locally, so this SDK needs a proof server and the compiled contract artifacts
on disk.

- **HYPERLANE_MIDNIGHT_CONTRACTS=\<path>**: the compiled contract tree from
  [hyperlane-midnight](https://github.com/equilibriumco/hyperlane-midnight)
  (`contracts/src/managed`), compiled with Compact 0.36.1. Each contract's
  `compiler/` directory has to be there next to `keys/` and `zkir/`: the keys
  and circuits are checked against its manifest. Export it before **building**
  this package, not only before using it: the build copies the artifacts in,
  and without it copies from whatever sibling checkout it happens to find. The
  packaged fallback carries verifier keys only, so proving fails at run time
  rather than at build time.
- **MIDNIGHT_PROOF_SERVER_URL=\<url>**: proof server to prove against, default
  local. There is no public proof server.
- **MIDNIGHT_STATE_DIR=\<path>**: holds the ownership secret, the private state
  and the maintenance committee keys this host holds. Losing it forfeits
  contract ownership and the ability to update circuits, so back it up after a
  deploy. Its `owner-state.json` is written readable by your user only, and a
  deploy will not start while it is readable by others. Its `wallet-state/`
  folder only saves time: without it the next command syncs the wallet from
  the start of the chain.
- **MIDNIGHT_STATE_PASSWORD=\<password>**: encrypts that state, and is required
  off a local devnet. It must pass Midnight.js's rules (at least 16 characters
  with three of upper case, lower case, digits and symbols, and no run like
  `1234`), which are checked before anything is sent. There is no rotation
  path, so set it before first use.
- **MIDNIGHT_SUBMIT_TIMEOUT_SECS=\<seconds>**: how long an agent lets a
  delivery, an announcement or a balance read run, 14400 unless set. Each
  syncs the wallet first, and a sync from the start of the chain grows with
  the chain, so raise it when one no longer fits.

## Setup

Node 22.12 or newer is required: the Midnight packages this SDK builds on do
not run on older versions.

Building this package requires the compiled Compact artifacts described above;
compile them in the contracts repository first.
