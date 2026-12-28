'use strict';
/**
 * IDE Agent Remote Control v2.0 — Shared Zero-Knowledge E2EE Core (AES-256-GCM)
 * Runs identically in Browser / Service Worker, Cloudflare Workers, and Node.js >= 18.
 * Zero external dependencies.
 */
const HOOK_VERSION = '2.1.1';
const HOOK_BUILD = 2101;

const E2EE_FACTORY = function () {
  function getCrypto() {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
      return globalThis.crypto;
    }
    throw new Error('WebCrypto API is unavailable');
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  class E2EEError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'E2EEError';
      this.code = code;
    }
  }

  function base64UrlEncode(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
    }
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlDecode(str) {
    if (typeof str !== 'string' || str.length === 0 || !/^[A-Za-z0-9_-]+$/.test(str)) {
      throw new E2EEError('INVALID_BASE64URL', 'Malformed base64url input');
    }
    if (str.length % 4 === 1) {
      throw new E2EEError('INVALID_BASE64URL', 'Invalid base64url length');
    }
    const padLen = (4 - (str.length % 4)) % 4;
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function randomBytes(length) {
    const c = getCrypto();
    const out = new Uint8Array(length);
    c.getRandomValues(out);
    return out;
  }

  function generateKeyBase64Url() {
    return base64UrlEncode(randomBytes(32));
  }

  function generatePairSecretBase64Url() {
    return base64UrlEncode(randomBytes(16));
  }

  function generateIdBase64Url(byteLen = 16) {
    return base64UrlEncode(randomBytes(byteLen));
  }

  function assertSafeTokenField(val, label) {
    if (typeof val !== 'string' || val.length === 0 || val.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(val)) {
      throw new E2EEError('INVALID_FIELD', `Invalid E2EE field: ${label}`);
    }
  }

  function buildAadString(deviceId, direction, seq, senderId = '') {
    assertSafeTokenField(deviceId, 'deviceId');
    assertSafeTokenField(direction, 'direction');
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new E2EEError('INVALID_SEQ', 'Sequence number must be an integer >= 1');
    }
    if (senderId) {
      assertSafeTokenField(senderId, 'senderId');
      return `v2|${deviceId}|${direction}|${senderId}|${seq}`;
    }
    return `v2|${deviceId}|${direction}|${seq}`;
  }

  function buildAad(deviceId, direction, seq, senderId = '') {
    return encoder.encode(buildAadString(deviceId, direction, seq, senderId));
  }

  function buildBlobAadString(deviceId, blobId, purpose = 'step_diff') {
    assertSafeTokenField(deviceId, 'deviceId');
    assertSafeTokenField(blobId, 'blobId');
    assertSafeTokenField(purpose, 'purpose');
    return `v2-blob|${deviceId}|${blobId}|${purpose}`;
  }

  function buildBlobAad(deviceId, blobId, purpose = 'step_diff') {
    return encoder.encode(buildBlobAadString(deviceId, blobId, purpose));
  }

  async function importKey(keyBase64Url, opts = {}) {
    const raw = base64UrlDecode(keyBase64Url);
    if (raw.byteLength !== 32) {
      throw new E2EEError('INVALID_KEY_LENGTH', 'AES-256 key must be exactly 32 bytes');
    }
    const extractable = Boolean(opts && opts.extractable);
    const c = getCrypto();
    return c.subtle.importKey(
      'raw',
      raw,
      { name: 'AES-GCM', length: 256 },
      extractable,
      ['encrypt', 'decrypt']
    );
  }

  async function resolveCryptoKey(keyOrB64u) {
    if (typeof keyOrB64u === 'string') {
      return importKey(keyOrB64u, { extractable: false });
    }
    if (keyOrB64u && typeof keyOrB64u === 'object' && keyOrB64u.type === 'secret') {
      return keyOrB64u;
    }
    throw new E2EEError('INVALID_KEY', 'Expected CryptoKey or base64url key string');
  }

  async function encryptJson(keyOrB64u, payloadObj, meta) {
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing encryption metadata');
    }
    const { deviceId, direction, seq, senderId = '' } = meta;
    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildAad(deviceId, direction, seq, senderId);
    const iv = randomBytes(12);
    const plaintext = encoder.encode(JSON.stringify(payloadObj));
    const c = getCrypto();
    const ctBuf = await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      key,
      plaintext
    );
    const env = {
      v: 2,
      dir: direction,
      seq,
      iv: base64UrlEncode(iv),
      ct: base64UrlEncode(new Uint8Array(ctBuf))
    };
    if (senderId) env.sid = senderId;
    return env;
  }

  async function decryptJson(keyOrB64u, envelope, meta) {
    if (!envelope || typeof envelope !== 'object' || envelope.v !== 2) {
      throw new E2EEError('INVALID_ENVELOPE', 'Unsupported or malformed E2EE envelope');
    }
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing decryption metadata');
    }
    const { deviceId, expectedDirection, expectedSenderId, replayGuard } = meta;
    const dir = envelope.dir;
    const seq = envelope.seq;
    const sid = typeof envelope.sid === 'string' ? envelope.sid : '';

    if (expectedDirection && dir !== expectedDirection) {
      throw new E2EEError('DIRECTION_MISMATCH', 'Envelope direction mismatch');
    }
    if (typeof expectedSenderId === 'string' && sid !== expectedSenderId) {
      throw new E2EEError('SENDER_MISMATCH', 'Envelope sender mismatch');
    }
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new E2EEError('INVALID_SEQ', 'Invalid envelope sequence number');
    }

    if (replayGuard) {
      replayGuard.check(deviceId, dir, sid, seq);
    }

    const iv = base64UrlDecode(envelope.iv);
    if (iv.byteLength !== 12) {
      throw new E2EEError('INVALID_IV', 'AES-GCM IV must be 12 bytes');
    }
    const ct = base64UrlDecode(envelope.ct);
    if (ct.byteLength < 17) {
      throw new E2EEError('INVALID_CIPHERTEXT', 'Ciphertext too short');
    }

    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildAad(deviceId, dir, seq, sid);
    const c = getCrypto();

    let plainBuf;
    try {
      plainBuf = await c.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        key,
        ct
      );
    } catch (_) {
      throw new E2EEError('AUTH_FAILED', 'AES-256-GCM authentication failed');
    }

    let parsed;
    try {
      parsed = JSON.parse(decoder.decode(new Uint8Array(plainBuf)));
    } catch (_) {
      throw new E2EEError('INVALID_JSON', 'Decrypted payload is not valid JSON');
    }

    // Commit sequence number strictly AFTER cryptographic authentication succeeds
    if (replayGuard) {
      replayGuard.commit(deviceId, dir, sid, seq);
    }

    return parsed;
  }

  async function encryptBlob(keyOrB64u, payloadObj, meta) {
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing blob encryption metadata');
    }
    const { deviceId, blobId, purpose = 'step_diff' } = meta;
    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildBlobAad(deviceId, blobId, purpose);
    const iv = randomBytes(12);
    const plaintext = encoder.encode(JSON.stringify(payloadObj));
    const c = getCrypto();
    const ctBuf = await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      key,
      plaintext
    );
    return {
      v: 2,
      kind: 'blob',
      bid: blobId,
      purp: purpose,
      iv: base64UrlEncode(iv),
      ct: base64UrlEncode(new Uint8Array(ctBuf))
    };
  }

  async function decryptBlob(keyOrB64u, envelope, meta) {
    if (!envelope || typeof envelope !== 'object' || envelope.v !== 2 || envelope.kind !== 'blob') {
      throw new E2EEError('INVALID_ENVELOPE', 'Unsupported or malformed E2EE blob envelope');
    }
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing blob decryption metadata');
    }
    const { deviceId, expectedBlobId, expectedPurpose = 'step_diff' } = meta;
    const bid = typeof envelope.bid === 'string' ? envelope.bid : '';
    const purp = typeof envelope.purp === 'string' ? envelope.purp : '';

    if (expectedBlobId && bid !== expectedBlobId) {
      throw new E2EEError('BLOB_ID_MISMATCH', 'Envelope blobId mismatch');
    }
    if (expectedPurpose && purp !== expectedPurpose) {
      throw new E2EEError('AUTH_FAILED', 'Envelope purpose mismatch');
    }

    const iv = base64UrlDecode(envelope.iv);
    if (iv.byteLength !== 12) {
      throw new E2EEError('INVALID_IV', 'AES-GCM IV must be 12 bytes');
    }
    const ct = base64UrlDecode(envelope.ct);
    if (ct.byteLength < 17) {
      throw new E2EEError('INVALID_CIPHERTEXT', 'Ciphertext too short');
    }

    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildBlobAad(deviceId, expectedBlobId || bid, expectedPurpose || purp);
    const c = getCrypto();

    let plainBuf;
    try {
      plainBuf = await c.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        key,
        ct
      );
    } catch (_) {
      throw new E2EEError('AUTH_FAILED', 'AES-256-GCM blob authentication failed');
    }

    try {
      return JSON.parse(decoder.decode(new Uint8Array(plainBuf)));
    } catch (_) {
      throw new E2EEError('INVALID_JSON', 'Decrypted blob payload is not valid JSON');
    }
  }

  async function encryptBlobBytes(keyOrB64u, plainBytes, meta) {
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing binary blob encryption metadata');
    }
    let bytes = null;
    if (plainBytes instanceof Uint8Array) {
      bytes = plainBytes;
    } else if (plainBytes instanceof ArrayBuffer) {
      bytes = new Uint8Array(plainBytes);
    } else if (ArrayBuffer.isView(plainBytes)) {
      bytes = new Uint8Array(plainBytes.buffer, plainBytes.byteOffset, plainBytes.byteLength);
    } else {
      throw new E2EEError('INVALID_PLAINTEXT', 'Expected Uint8Array or ArrayBuffer');
    }
    const { deviceId, blobId, purpose = 'visual_snap' } = meta;
    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildBlobAad(deviceId, blobId, purpose);
    const iv = randomBytes(12);
    const c = getCrypto();
    const ctBuf = await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      key,
      bytes
    );
    return {
      v: 2,
      kind: 'blob',
      bid: blobId,
      purp: purpose,
      iv: base64UrlEncode(iv),
      ct: base64UrlEncode(new Uint8Array(ctBuf))
    };
  }

  async function decryptBlobBytes(keyOrB64u, envelope, meta) {
    if (!envelope || typeof envelope !== 'object' || envelope.v !== 2 || envelope.kind !== 'blob') {
      throw new E2EEError('INVALID_ENVELOPE', 'Unsupported or malformed E2EE binary blob envelope');
    }
    if (!meta || typeof meta !== 'object') {
      throw new E2EEError('INVALID_META', 'Missing binary blob decryption metadata');
    }
    const { deviceId, expectedBlobId, expectedPurpose = 'visual_snap' } = meta;
    const bid = typeof envelope.bid === 'string' ? envelope.bid : '';
    const purp = typeof envelope.purp === 'string' ? envelope.purp : '';

    if (expectedBlobId && bid !== expectedBlobId) {
      throw new E2EEError('BLOB_ID_MISMATCH', 'Envelope blobId mismatch');
    }
    if (expectedPurpose && purp !== expectedPurpose) {
      throw new E2EEError('AUTH_FAILED', 'Envelope purpose mismatch');
    }

    const iv = base64UrlDecode(envelope.iv);
    if (iv.byteLength !== 12) {
      throw new E2EEError('INVALID_IV', 'AES-GCM IV must be 12 bytes');
    }
    const ct = base64UrlDecode(envelope.ct);
    if (ct.byteLength < 16) {
      throw new E2EEError('INVALID_CIPHERTEXT', 'Ciphertext too short');
    }

    const key = await resolveCryptoKey(keyOrB64u);
    const aad = buildBlobAad(deviceId, expectedBlobId || bid, expectedPurpose || purp);
    const c = getCrypto();

    let plainBuf;
    try {
      plainBuf = await c.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        key,
        ct
      );
    } catch (_) {
      throw new E2EEError('AUTH_FAILED', 'AES-256-GCM binary blob authentication failed');
    }

    return new Uint8Array(plainBuf);
  }

  function createReplayGuard(initialState = {}) {
    const map = new Map();
    if (initialState && typeof initialState === 'object') {
      for (const [k, v] of Object.entries(initialState)) {
        if (Number.isSafeInteger(v) && v >= 0) map.set(k, v);
      }
    }
    function streamKey(deviceId, dir, sid = '') {
      return `${deviceId}|${dir}|${sid}`;
    }
    return {
      check(deviceId, dir, sid, seq) {
        const k = streamKey(deviceId, dir, sid);
        const last = map.get(k) || 0;
        if (seq <= last) {
          throw new E2EEError('REPLAY_DETECTED', `Replay blocked: seq ${seq} <= ${last}`);
        }
      },
      commit(deviceId, dir, sid, seq) {
        const k = streamKey(deviceId, dir, sid);
        const last = map.get(k) || 0;
        if (seq > last) map.set(k, seq);
      },
      getLastSeq(deviceId, dir, sid = '') {
        return map.get(streamKey(deviceId, dir, sid)) || 0;
      },
      toJSON() {
        const out = {};
        for (const [k, v] of map.entries()) out[k] = v;
        return out;
      }
    };
  }

  function buildPairFragment({ deviceId, pairSecret, keyBase64Url }) {
    assertSafeTokenField(deviceId, 'deviceId');
    const pBytes = base64UrlDecode(pairSecret);
    if (pBytes.byteLength !== 16) {
      throw new E2EEError('INVALID_PAIR_SECRET', 'pairSecret must be 16 bytes');
    }
    const kBytes = base64UrlDecode(keyBase64Url);
    if (kBytes.byteLength !== 32) {
      throw new E2EEError('INVALID_KEY_LENGTH', 'E2EE key must be 32 bytes');
    }
    return `#v=2&d=${encodeURIComponent(deviceId)}&p=${encodeURIComponent(pairSecret)}&k=${encodeURIComponent(keyBase64Url)}`;
  }

  function buildPairUrl(baseOrigin, params) {
    const cleanOrigin = String(baseOrigin || '').replace(/\/+$/, '');
    return `${cleanOrigin}/${buildPairFragment(params)}`;
  }

  function parsePairFragment(input) {
    if (typeof input !== 'string' || !input) {
      throw new E2EEError('INVALID_QR', 'Empty QR or fragment');
    }
    let rawHash = input.trim();
    const hashIdx = rawHash.indexOf('#');
    if (hashIdx >= 0) rawHash = rawHash.slice(hashIdx + 1);
    const sp = new URLSearchParams(rawHash);
    const v = sp.get('v');
    const deviceId = sp.get('d') || '';
    const pairSecret = sp.get('p') || '';
    const keyBase64Url = sp.get('k') || '';
    if (v !== '2') {
      throw new E2EEError('UNSUPPORTED_VERSION', 'Expected QR protocol v=2');
    }
    assertSafeTokenField(deviceId, 'deviceId');
    if (base64UrlDecode(pairSecret).byteLength !== 16) {
      throw new E2EEError('INVALID_PAIR_SECRET', 'Invalid pairSecret length');
    }
    if (base64UrlDecode(keyBase64Url).byteLength !== 32) {
      throw new E2EEError('INVALID_KEY_LENGTH', 'Invalid E2EE key length');
    }
    return { version: 2, deviceId, pairSecret, keyBase64Url };
  }

  return {
    E2EEError,
    base64UrlEncode,
    base64UrlDecode,
    bytesToBase64Url: base64UrlEncode,
    base64UrlToBytes: base64UrlDecode,
    randomBytes,
    generateKeyBase64Url,
    generatePairSecretBase64Url,
    generateIdBase64Url,
    buildAadString,
    buildAad,
    buildBlobAadString,
    buildBlobAad,
    importKey,
    encryptJson,
    decryptJson,
    encryptBlob,
    decryptBlob,
    encryptBlobBytes,
    decryptBlobBytes,
    createReplayGuard,
    buildPairFragment,
    buildPairUrl,
    parsePairFragment
  };
};

const exportedApi = E2EE_FACTORY();
exportedApi.toBrowserScript = function () {
  return `'use strict';\n(function(root){ var __name = function(fn){ return fn; }; root.AgentE2EE = (${E2EE_FACTORY.toString()})(); })(typeof self !== 'undefined' ? self : globalThis);\n`;
};

if (typeof module === 'object' && module.exports) {
  module.exports = exportedApi;
}
if (typeof globalThis !== 'undefined') {
  globalThis.AgentE2EE = exportedApi;
}
