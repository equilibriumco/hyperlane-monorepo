/**
 * The maintenance committee every Midnight deploy ends with. The deploy key is
 * a 1-of-1 authority only until the last transaction of the deploy, which
 * replaces it with a committee of at least three verifying keys and a
 * threshold of two, so no key on its own can change a verifier key or the
 * authority.
 */
import * as ledger from '@midnightntwrk/ledger-v9';
import type {
  Signature,
  SignatureVerifyingKey,
  SigningKey,
} from '@midnightntwrk/ledger-v9';

export const MAINTENANCE_THRESHOLD = 2;
export const MIN_COMMITTEE_SIZE = 3;

const KINDS: ReadonlyArray<SignatureVerifyingKey['tag']> = ['schnorr', 'ecdsa'];
const COMMITTEE_ENV = 'MIDNIGHT_MAINTENANCE_COMMITTEE';

/** The form `MIDNIGHT_MAINTENANCE_COMMITTEE` takes for one key: `<kind>:<hex>`. */
export function formatVerifyingKey(key: SignatureVerifyingKey): string {
  return `${key.tag}:${key.value}`;
}

function parseTagged(
  token: string,
  label: string,
  what: string,
): { tag: SignatureVerifyingKey['tag']; value: string } {
  const [tag, value, ...rest] = token.split(':');
  if (
    !tag ||
    !value ||
    rest.length > 0 ||
    !KINDS.includes(tag as SignatureVerifyingKey['tag'])
  ) {
    throw new Error(
      `${label}: expected <kind>:<hex> with kind ${KINDS.join(' or ')}, got '${token}'`,
    );
  }
  if (!/^[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0) {
    throw new Error(`${label}: '${token}' is not a hex ${what}`);
  }
  return {
    tag: tag as SignatureVerifyingKey['tag'],
    value: value.toLowerCase(),
  };
}

export function parseVerifyingKey(
  token: string,
  label = COMMITTEE_ENV,
): SignatureVerifyingKey {
  const key = parseTagged(token, label, 'verifying key');
  // The ledger checks the key only at the hand-over, after the deploy.
  try {
    new ledger.ContractMaintenanceAuthority([key], 1, 0n);
  } catch (e) {
    throw new Error(
      `${label}: '${token}' is not a ${key.tag} verifying key: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return key;
}

/**
 * The shape every committee this package sets: at least three keys, none
 * twice, two to sign. A lower threshold lets one key change the contract
 * alone, a higher one locks it once a single key is lost.
 */
export function assertCommitteeShape(
  committee: readonly SignatureVerifyingKey[],
  threshold: number,
  label: string,
): void {
  if (committee.length < MIN_COMMITTEE_SIZE) {
    throw new Error(
      `${label}: at least ${MIN_COMMITTEE_SIZE} keys are needed for a ` +
        `threshold of ${MAINTENANCE_THRESHOLD}, got ${committee.length}`,
    );
  }
  if (new Set(committee.map(formatVerifyingKey)).size !== committee.length) {
    throw new Error(`${label}: the same key is listed twice`);
  }
  if (threshold !== MAINTENANCE_THRESHOLD) {
    throw new Error(
      `${label}: a committee needs ${MAINTENANCE_THRESHOLD} signatures, ` +
        `this one asks for ${String(threshold)}`,
    );
  }
}

export function parseCommittee(
  raw: string,
  label = COMMITTEE_ENV,
): SignatureVerifyingKey[] {
  const keys = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((token) => parseVerifyingKey(token, label));
  assertCommitteeShape(keys, MAINTENANCE_THRESHOLD, label);
  return keys;
}

/** The committee the operator brings, or null for a sampled one. */
export function committeeFromEnv(): SignatureVerifyingKey[] | null {
  const raw = process.env[COMMITTEE_ENV];
  return raw ? parseCommittee(raw) : null;
}

/**
 * A hand-over from the keys this host holds to keys held elsewhere: a key of
 * the committee it replaces would stay on this host, so none may come back.
 */
export function assertNoKeyKept(
  next: readonly SignatureVerifyingKey[],
  current: readonly SignatureVerifyingKey[],
): void {
  const held = new Set(current.map(formatVerifyingKey));
  const kept = next.map(formatVerifyingKey).filter((key) => held.has(key));
  if (kept.length > 0) {
    throw new Error(
      `${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} in the committee ` +
        'being replaced, whose keys this host holds. Ask each holder for a key ' +
        'made on their own machine.',
    );
  }
}

/**
 * A holder's key file: the JSON of the ledger's signing key, as
 * `warp midnight maintenance-key` writes it. Errors never quote the file.
 */
export function parseSigningKey(raw: string, file: string): SigningKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not a maintenance key file (not JSON)`);
  }
  const { tag, value } = (parsed ?? {}) as { tag?: unknown; value?: unknown };
  if (
    typeof tag !== 'string' ||
    !KINDS.includes(tag as SigningKey['tag']) ||
    typeof value !== 'string' ||
    !/^[0-9a-fA-F]+$/.test(value)
  ) {
    throw new Error(
      `${file} is not a maintenance key file (expected {"tag": "${KINDS.join('" or "')}", "value": "<hex>"})`,
    );
  }
  const key = { tag: tag as SigningKey['tag'], value: value.toLowerCase() };
  try {
    ledger.signatureVerifyingKey(key);
  } catch {
    throw new Error(`${file} does not hold a valid ${tag} signing key`);
  }
  return key;
}

export function formatSignature(signature: Signature): string {
  return `${signature.tag}:${signature.value}`;
}

export function parseSignature(token: string, label: string): Signature {
  return parseTagged(token, label, 'signature');
}
