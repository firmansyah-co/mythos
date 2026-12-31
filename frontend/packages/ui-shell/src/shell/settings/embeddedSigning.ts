import type { ArtifactKey, EmbeddedStatus, SignedProgram } from '../../api/client';

const decode = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Parse the V1 signing message for review. The controller verifies the signature and MLAR. */
export function reviewMessage(encoded: string, status: EmbeddedStatus) {
  const bytes = decode(encoded);
  const view = new DataView(bytes.buffer);
  const domain = new TextEncoder().encode('MYTHOS-ARTIFACT-AUTH-V1\0');
  let offset = domain.length;
  if (!domain.every((b, i) => b === bytes[i]) || view.getUint32(offset, true) !== status.target_profile ||
      bytes[offset + 4] !== 1) throw new Error('Wrong target or signing format.');
  offset += 5;
  const number = () => {
    const n = Number(view.getBigUint64(offset, true));
    offset += 8;
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid message length or revision.');
    return n;
  };
  const revision = number();
  const field = () => {
    const size = number();
    if (size > bytes.length - offset) throw new Error('Truncated message.');
    const value = bytes.subarray(offset, offset + size);
    offset += size;
    return value;
  };
  const text = new TextDecoder('utf-8', { fatal: true });
  const name = text.decode(field());
  const version = text.decode(field());
  const envelope = field();
  const header = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  if (offset !== bytes.length || text.decode(envelope.subarray(0, 4)) !== 'MLAR' ||
      header.getUint32(8, true) !== status.target_profile) throw new Error('Invalid target envelope.');
  const budget = header.getUint32(20, true);
  return { bytes, name, version, revision, budget };
}

export function readPackage(raw: string): SignedProgram {
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Object.keys(data).length !== 3 ||
      !['key_id', 'message_b64', 'signature_b64'].every((field) => typeof (data as Record<string, unknown>)[field] === 'string')) {
    throw new Error('Choose a signed Logic program package.');
  }
  return data as SignedProgram;
}

export async function signLocally(key: ArtifactKey, secret: string, bytes: Uint8Array<ArrayBuffer>) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Local signing requires HTTPS or localhost. You can import a signed package.');
  const publicBytes = decode(key.public_key_b64);
  let pkcs8 = decode(secret.trim());
  // The controller generates RFC 5958 keys with the optional public key. WebCrypto
  // accepts the PKCS#8 v1 encoding. Convert only the exact Ed25519 shape emitted by ring.
  const prefix = [0x30, 0x51, 2, 1, 1, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20];
  if (pkcs8.length === 83 && prefix.every((b, i) => pkcs8[i] === b) &&
      pkcs8[48] === 0x81 && pkcs8[49] === 33 && pkcs8[50] === 0) {
    if (!publicBytes.every((b, i) => b === pkcs8[51 + i])) {
      pkcs8.fill(0);
      throw new Error('The private key does not match this producer.');
    }
    const v1 = pkcs8.slice(0, 48);
    pkcs8.fill(0);
    v1[1] = 46;
    v1[4] = 0;
    pkcs8 = v1;
  }
  try {
    const signer = await subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
    const publicKey = await subtle.importKey('raw', publicBytes, 'Ed25519', false, ['verify']);
    const signature = await subtle.sign('Ed25519', signer, bytes);
    if (!await subtle.verify('Ed25519', publicKey, signature, bytes)) throw new Error('The private key does not match this producer.');
    return btoa(String.fromCharCode(...new Uint8Array(signature)));
  } finally {
    pkcs8.fill(0);
  }
}
