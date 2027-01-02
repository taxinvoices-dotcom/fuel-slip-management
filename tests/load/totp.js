import crypto from 'k6/crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * WHY: finance reads need a fresh authenticator code. The secret arrives from setup, and
 * the code is minted here so the run does not keep a logged-in browser. The algorithm is
 * the same RFC 6238 SHA-1 step the API checks.
 */
export function totpCode(secret, nowMs) {
  const key = base32Decode(secret);
  const step = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000 / 30);
  const message = new Array(8);
  let remaining = step;
  for (let index = 7; index >= 0; index -= 1) {
    message[index] = remaining & 255;
    remaining = Math.floor(remaining / 256);
  }
  const hmacHex = crypto.hmac('sha1', bytesToBuffer(key), bytesToBuffer(message), 'hex');
  const hmac = hexToBytes(hmacHex);
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const digits = (binary % 1000000).toString();
  return digits.padStart(6, '0');
}

function base32Decode(secret) {
  const clean = String(secret).replace(/=+$/g, '').toUpperCase().replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let index = 0; index < clean.length; index += 1) {
    const mapped = BASE32.indexOf(clean[index]);
    if (mapped < 0) {
      throw new Error('TOTP secret is not valid base32.');
    }
    value = (value << 5) | mapped;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return bytes;
}

function bytesToBuffer(bytes) {
  const buffer = new ArrayBuffer(bytes.length);
  const view = new Uint8Array(buffer);
  for (let index = 0; index < bytes.length; index += 1) {
    view[index] = bytes[index];
  }
  return buffer;
}

function hexToBytes(hex) {
  const bytes = [];
  for (let index = 0; index < hex.length; index += 2) {
    bytes.push(parseInt(hex.slice(index, index + 2), 16));
  }
  return bytes;
}
