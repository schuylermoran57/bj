// Sign-In with Ethereum (EIP-4361) message for the PvP table.
// Shared by the server and the browser bundle, so no Node imports here.
// Wallets such as MetaMask recognise this format, check the domain against the
// page origin, and show a "Sign-in request" screen instead of a raw-text warning.

export const PVP_SIWE_STATEMENT =
  'Sign in to the Free BJ PvP table. This does not send a transaction or cost gas.';

export interface PvpSiweFields {
  /** host[:port] of the page, e.g. app.example.com */
  domain: string;
  /** EIP-55 checksummed wallet address */
  address: string;
  /** Origin of the page, e.g. https://app.example.com */
  uri: string;
  chainId: number;
  /** At least 8 alphanumeric characters */
  nonce: string;
  /** ISO 8601 timestamp */
  issuedAt: string;
}

export function formatPvpSiweMessage(f: PvpSiweFields): string {
  return [
    `${f.domain} wants you to sign in with your Ethereum account:`,
    f.address,
    '',
    PVP_SIWE_STATEMENT,
    '',
    `URI: ${f.uri}`,
    'Version: 1',
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
  ].join('\n');
}

const SIWE_RE =
  /^([A-Za-z0-9.\-]+(?::\d{1,5})?) wants you to sign in with your Ethereum account:\n(0x[0-9a-fA-F]{40})\n\n([^\n]*)\n\nURI: ([^\n]+)\nVersion: 1\nChain ID: (\d{1,12})\nNonce: ([A-Za-z0-9]{8,64})\nIssued At: ([^\n]+)$/;

/** Parses a message produced by formatPvpSiweMessage. Returns null for anything else. */
export function parsePvpSiweMessage(message: string): PvpSiweFields | null {
  const m = SIWE_RE.exec(message);
  if (!m) return null;
  const [, domain, address, statement, uri, chainIdRaw, nonce, issuedAt] = m;
  if (statement !== PVP_SIWE_STATEMENT) return null;
  const chainId = Number(chainIdRaw);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  const fields: PvpSiweFields = {
    domain: domain!,
    address: address!,
    uri: uri!,
    chainId,
    nonce: nonce!,
    issuedAt: issuedAt!,
  };
  // Reject anything that does not round-trip exactly (extra fields, odd spacing).
  return formatPvpSiweMessage(fields) === message ? fields : null;
}

export function randomSiweNonce(length = 16): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}
