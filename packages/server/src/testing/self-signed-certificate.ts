/**
 * Self-signed certificate for the HTTPS fake device (step 92).
 *
 * Generated per test process instead of committing a key: `*.pem`/`*.key` are
 * gitignored as secrets, and a private key in the repository — even a test
 * one — would be flagged by any secret scanner. There is no library for it
 * (rule 2 of AGENTS.md), and node:crypto has no X.509 builder, so the
 * certificate is encoded here by hand: a minimal DER writer for the handful
 * of types an X.509 v3 certificate needs, EC P-256 key, ECDSA-SHA256 signature.
 *
 * Like the terminal's own certificate (recon В13): CN only, no SAN — the client
 * skips the hostname check and trusts the pinned certificate, not a name.
 */
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export type SelfSignedCertificate = {
  /** PEM of the certificate — what Bun.serve sends and what the client pins. */
  cert: string;
  /** PEM of the private key (PKCS#8). Lives only in memory. */
  key: string;
};

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(value.length), value]);
}

const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, 'utf8'));
const utcTime = (date: Date) =>
  tlv(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));
const bitString = (bytes: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const explicit = (n: number, value: Buffer) => tlv(0xa0 + n, value);

/**
 * DER INTEGER, positive and minimal. Leading zero bytes are dropped: DER allows
 * none that the next bit does not need, and BoringSSL rejects the certificate
 * otherwise (`INVALID_INTEGER`) — a random 16-byte serial starts with 0x00 once
 * in 256 certificates, which made the HTTPS e2e fail now and then.
 */
function integer(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const trimmed = bytes.subarray(start);
  // A leading 1 bit would make it negative.
  const value = trimmed[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
  return tlv(0x02, value);
}

function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a! * 40 + b!];
  for (const part of rest) {
    const chunk: number[] = [];
    let v = part;
    do {
      chunk.unshift(v & 0x7f);
      v >>= 7;
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

const ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2';
const COMMON_NAME = '2.5.4.3';

function toPem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function createSelfSignedCertificate(commonName = 'fake-isapi-device'): SelfSignedCertificate {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = sequence(set(sequence(oid(COMMON_NAME), utf8(commonName))));
  const algorithm = sequence(oid(ECDSA_WITH_SHA256));
  const now = Date.now();

  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))), // v3
    integer(serial),
    algorithm,
    name,
    sequence(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 24 * 3_600_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  // For an EC key node:crypto signs in DER (r, s) — the form X.509 expects.
  const signature = sign('sha256', tbs, privateKey);
  const certificate = sequence(tbs, algorithm, bitString(signature));

  return {
    cert: toPem('CERTIFICATE', certificate),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
