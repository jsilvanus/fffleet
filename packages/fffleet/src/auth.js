// App login: OAuth2 client credentials, short-lived Ed25519-signed JWTs, scopes. No dependencies.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, scrypt, sign, timingSafeEqual, verify } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { FleetError } from './job-record.js';

const scryptAsync = promisify(scrypt);

/**
 * `jobs`: submit and see your own jobs. `metrics`: /metrics and service discovery. `admin`: everything, all owners.
 * `worker`: register a worker and send heartbeats, nothing else. `dispatch`: call a worker's job API for every
 * owner (held by the orchestrator only). `tunnel`: the sshd helpers (authorized keys and revoked tunnels), nothing else.
 */
export const SCOPES = ['jobs', 'metrics', 'admin', 'worker', 'dispatch', 'tunnel'];

/** External (issuer) scope names mapped to the scopes above unless the operator maps them differently. */
export const DEFAULT_EXTERNAL_SCOPES = Object.freeze({
  'fleet:submit': 'jobs',
  'fleet:work': 'worker',
  'fleet:dispatch': 'dispatch',
  'fleet:admin': 'admin',
  'fleet:metrics': 'metrics',
});
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const LEEWAY_S = 30;

const b64url = buf => Buffer.from(buf).toString('base64url');

/** Hashes a client secret for the clients file: `scrypt$N$r$p$salt$hash`. */
export async function hashSecret(secret) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(secret, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, b64url(salt), b64url(hash)].join('$');
}

// Compared against when the client id is unknown, so a wrong id costs as long as a wrong secret.
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64url(Buffer.alloc(16))}$${b64url(Buffer.alloc(32))}`;

/** Checks a secret against a `hashSecret` value in constant time. */
export async function verifySecret(secret, stored) {
  const parts = String(stored ?? DUMMY_HASH).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, 'base64url');
  let got;
  try {
    got = await scryptAsync(String(secret), Buffer.from(salt, 'base64url'), want.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * Number(N) * Number(r) });
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A random client secret (256 bits, base64url). */
export function generateSecret() {
  return b64url(randomBytes(32));
}

/**
 * Loads the Ed25519 signing key from `path`, creating it (mode 0600) when the file does not exist.
 * Without a path the key is generated in memory: tokens then stop working when the process restarts.
 */
export function loadSigningKey(path) {
  if (path && existsSync(path)) return createPrivateKey(readFileSync(path));
  const { privateKey } = generateKeyPairSync('ed25519');
  if (path) writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return privateKey;
}

function keyId(publicKey) {
  return createHash('sha256').update(publicKey.export({ format: 'jwk' }).x).digest('base64url').slice(0, 16);
}

/**
 * Issues tokens.
 * @param {object} opts
 * @param {import('node:crypto').KeyObject | string} opts.privateKey   Ed25519 private key (KeyObject or PEM).
 * @param {string} [opts.issuer]
 * @param {number} [opts.ttlSeconds]
 */
export function createTokenSigner({ privateKey, issuer = 'fffleet', ttlSeconds = 3600 }) {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  const publicKey = createPublicKey(key);
  const kid = keyId(publicKey);
  const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid }));
  return {
    kid,
    issuer,
    ttlSeconds,
    /** @param {{ sub: string, scope: string[] }} claims */
    sign({ sub, scope }) {
      const iat = Math.floor(Date.now() / 1000);
      const payload = b64url(JSON.stringify({ iss: issuer, sub, scope: scope.join(' '), iat, exp: iat + ttlSeconds, jti: randomUUID() }));
      const signature = sign(null, Buffer.from(`${header}.${payload}`), key);
      return `${header}.${payload}.${b64url(signature)}`;
    },
    /** The public key as a JWK Set, for GET /v1/auth/keys. */
    jwks() {
      return { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' }] };
    },
    publicKey,
  };
}

/**
 * Verifies tokens. `getKey(kid)` returns a public KeyObject or null.
 * Only the algorithms in `algorithms` are accepted (default EdDSA, fffleet's own tokens; an external
 * issuer's tokens are typically `['RS256']`). With `audience` the token's `aud` must contain it.
 * @returns {(token: string) => Promise<{ sub: string, scope: string[], exp: number } | null>}
 */
export function createTokenVerifier({ getKey, issuer = 'fffleet', audience = null, algorithms = ['EdDSA'] }) {
  return async token => {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!algorithms.includes(header?.alg) || typeof header.kid !== 'string') return null;
    const key = await getKey(header.kid);
    if (!key) return null;
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2], 'base64url');
    let ok = false;
    try {
      if (header.alg === 'EdDSA') ok = key.asymmetricKeyType === 'ed25519' && verify(null, data, key, sig);
      else if (header.alg === 'RS256') ok = key.asymmetricKeyType === 'rsa' && verify('sha256', data, key, sig);
    } catch {
      ok = false;
    }
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== issuer || typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < now) return null;
    if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_S > now) return null;
    if (audience) {
      const aud = [].concat(claims.aud ?? []);
      if (!aud.includes(audience)) return null;
    }
    // `scope` is a space-separated string (RFC 8693) or, with some issuers, `scp`/`scope` as an array.
    const raw = claims.scope ?? claims.scp ?? '';
    const scope = (Array.isArray(raw) ? raw : String(raw).split(' ')).filter(Boolean);
    return { sub: claims.sub, scope, exp: claims.exp };
  };
}

/**
 * Fetches public keys from a JWK Set URL (an orchestrator's /v1/auth/keys, or an external issuer's) and caches them.
 * Ed25519 and RSA keys are read. An unknown key id triggers a refetch at most every `minRefreshMs`.
 * A failed refetch keeps the keys already cached, so a short outage of the issuer does not stop verification.
 */
export function createRemoteKeySet(url, { fetch: f = globalThis.fetch, minRefreshMs = 30000 } = {}) {
  let keys = new Map();
  let fetchedAt = 0;
  let pending = null;
  async function refresh() {
    fetchedAt = Date.now();
    const res = await f(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`key set returned HTTP ${res.status}`);
    const body = await res.json();
    const next = new Map();
    for (const k of body.keys ?? []) {
      if (typeof k.kid !== 'string' || k.use === 'enc' || !((k.kty === 'OKP' && k.crv === 'Ed25519') || k.kty === 'RSA')) continue;
      try {
        next.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
      } catch {
        // A malformed key is skipped; the others still work.
      }
    }
    keys = next;
  }
  return async kid => {
    if (!keys.has(kid) && Date.now() - fetchedAt >= minRefreshMs) {
      pending ??= refresh().catch(() => {}).finally(() => (pending = null));
      await pending;
    }
    return keys.get(kid) ?? null;
  };
}

/**
 * Who a request is from. `scopes` decide what it may do; `admin` sees and controls every owner's jobs.
 * @typedef {{ sub: string, scopes: Set<string>, admin: boolean, all: boolean }} Principal
 * `all`: sees and controls every owner's jobs (`admin`, and `dispatch`, which is the orchestrator calling a worker).
 */

/** @returns {Principal} */
export function principal(sub, scopes) {
  const set = new Set(scopes);
  if (set.has('admin')) for (const s of SCOPES) set.add(s);
  if (set.has('dispatch')) set.add('jobs');
  return { sub, scopes: set, admin: set.has('admin'), all: set.has('admin') || set.has('dispatch') };
}

/** The principal used when no authentication is configured: everything is allowed. */
export const OPEN = principal('anonymous', ['admin']);

export function bearerOf(req) {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

export function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Parses `external=internal` pairs ("fleet:submit=jobs,fleet:work=worker") into a map.
 * Accepts a string, an object or a Map; `null` gives the defaults. Unknown internal scopes are an error.
 * @returns {Map<string, string>}
 */
export function parseScopeMap(spec = null) {
  let entries;
  if (spec instanceof Map) entries = [...spec];
  else if (spec && typeof spec === 'object') entries = Object.entries(spec);
  else if (typeof spec === 'string' && spec.trim()) entries = spec.split(',').map(p => p.trim()).filter(Boolean).map(p => p.split('=').map(x => x.trim()));
  else entries = Object.entries(DEFAULT_EXTERNAL_SCOPES);
  const map = new Map();
  for (const [from, to] of entries) {
    if (!from || !SCOPES.includes(to)) throw new Error(`scope map: "${from}=${to}" must map to one of ${SCOPES.join(', ')}`);
    map.set(from, to);
  }
  return map;
}

/**
 * Settings for tokens from an external OIDC issuer (a service-token provider), RS256 or EdDSA.
 * @typedef {object} ExternalIssuer
 * @property {string} issuer       Expected `iss`.
 * @property {string} jwksUrl      Where the public keys are.
 * @property {string} audience     Expected `aud` (this surface's resource identifier).
 * @property {string | object | Map<string, string>} [scopes]   External scope name to internal scope (see parseScopeMap).
 * @property {typeof globalThis.fetch} [fetch]
 */

/**
 * Builds the `external` option of createAuthenticator from ExternalIssuer settings.
 * @param {ExternalIssuer} opts
 */
export function createExternalIssuer({ issuer, jwksUrl, audience, scopes = null, fetch: f = globalThis.fetch, algorithms = ['RS256', 'EdDSA'] }) {
  if (!issuer || !jwksUrl || !audience) throw new Error('an external issuer needs issuer, jwksUrl and audience');
  return {
    issuer,
    audience,
    scopeMap: parseScopeMap(scopes),
    verify: createTokenVerifier({ getKey: createRemoteKeySet(jwksUrl, { fetch: f }), issuer, audience, algorithms }),
  };
}

function peekIssuer(jwt) {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))?.iss ?? null;
  } catch {
    return null;
  }
}

/**
 * Builds an authenticator: a function from a request to a Principal, or null when the request
 * carries no valid credentials.
 * @param {object} opts
 * @param {string | null} [opts.token]        A static token that is granted `admin`.
 * @param {((token: string) => Promise<{ sub: string, scope: string[] } | null>) | null} [opts.verify]
 * @param {(sub: string) => boolean} [opts.isActive]   Rejects tokens of clients that were removed.
 * @param {ReturnType<typeof createExternalIssuer> | null} [opts.external]  Tokens from an external issuer. Revocation is the token's lifetime (no `isActive` check).
 * @param {boolean} [opts.open]               Without any credentials configured, allow everything.
 */
export function createAuthenticator({ token = null, verify: verifyToken = null, isActive = () => true, external = null, open = !token && !verifyToken && !external }) {
  return async req => {
    if (open) return OPEN;
    const given = bearerOf(req);
    if (!given) return null;
    if (token && sameSecret(given, token)) return principal('admin', ['admin']);
    if (given.split('.').length !== 3) return null;
    // The issuer is read from the unverified payload only to choose which verifier runs; nothing is trusted before its signature is checked.
    if (external && peekIssuer(given) === external.issuer) {
      const claims = await external.verify(given);
      if (!claims) return null;
      const scopes = claims.scope.map(s => external.scopeMap.get(s)).filter(Boolean);
      return principal(claims.sub, scopes);
    }
    if (!verifyToken) return null;
    const claims = await verifyToken(given);
    if (!claims || !isActive(claims.sub)) return null;
    return principal(claims.sub, claims.scope.filter(s => SCOPES.includes(s)));
  };
}

/**
 * Reads the clients file, reloading it when it changes on disk.
 * Format: { "clients": [{ "id": "app", "secretHash": "scrypt$...", "scopes": ["jobs"] }] }
 */
export function createClientStore(source) {
  if (!source) return null;
  if (typeof source !== 'string') return staticStore(source);
  let mtime = -1;
  let checkedAt = 0;
  let store = staticStore([]);
  const reload = () => {
    if (Date.now() - checkedAt < 1000) return store;
    checkedAt = Date.now();
    const m = statSync(source).mtimeMs;
    if (m !== mtime) {
      store = staticStore(JSON.parse(readFileSync(source, 'utf8')).clients ?? []);
      mtime = m;
    }
    return store;
  };
  reload();
  return { get: id => reload().get(id), has: id => reload().has(id), get size() { return reload().size; } };
}

function staticStore(list) {
  const map = new Map();
  for (const c of list) {
    if (!c || typeof c.id !== 'string' || !c.id || typeof c.secretHash !== 'string') throw new Error('each client needs id and secretHash');
    const scopes = Array.isArray(c.scopes) && c.scopes.length ? c.scopes : ['jobs'];
    for (const s of scopes) if (!SCOPES.includes(s)) throw new Error(`client ${c.id}: unknown scope "${s}"`);
    map.set(c.id, { id: c.id, secretHash: c.secretHash, scopes });
  }
  return { get: id => map.get(id) ?? null, has: id => map.has(id), get size() { return map.size; } };
}

/**
 * The OAuth2 token endpoint (client credentials grant, RFC 6749 4.4).
 * Reads client_id/client_secret from HTTP Basic or the form body; `scope` may narrow the grant.
 * @returns {Promise<{ status: number, body: object, headers?: Record<string, string> }>}
 */
export async function issueToken({ req, body, clients, signer }) {
  const params = body instanceof URLSearchParams ? Object.fromEntries(body) : (body ?? {});
  let id = params.client_id;
  let secret = params.client_secret;
  let basic = false;
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Basic ')) {
    basic = true;
    const raw = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = raw.indexOf(':');
    try {
      id = decodeURIComponent(raw.slice(0, colon).replace(/\+/g, ' '));
      secret = decodeURIComponent(raw.slice(colon + 1).replace(/\+/g, ' '));
    } catch {
      return oauthError(400, 'invalid_request', 'malformed Basic credentials');
    }
  }
  if (params.grant_type !== 'client_credentials') return oauthError(400, 'unsupported_grant_type', 'only client_credentials is supported');
  if (!id || !secret) return oauthError(401, 'invalid_client', 'client_id and client_secret are required', basic);
  const client = clients?.get(id) ?? null;
  const ok = await verifySecret(secret, client?.secretHash);
  if (!client || !ok) return oauthError(401, 'invalid_client', 'unknown client or wrong secret', basic);
  const requested = String(params.scope ?? '').split(/\s+/).filter(Boolean);
  const scope = requested.length ? requested : client.scopes;
  // `admin` implies every scope, so an admin app can ask for a narrower token.
  const allowedScopes = principal(id, client.scopes).scopes;
  if (!scope.every(s => allowedScopes.has(s))) return oauthError(400, 'invalid_scope', `client ${id} may request: ${[...allowedScopes].join(' ')}`);
  return {
    status: 200,
    headers: { 'cache-control': 'no-store', pragma: 'no-cache' },
    body: { access_token: signer.sign({ sub: id, scope }), token_type: 'Bearer', expires_in: signer.ttlSeconds, scope: scope.join(' ') },
  };
}

function oauthError(status, error, description, basic = false) {
  return {
    status,
    headers: { 'cache-control': 'no-store', ...(status === 401 && basic ? { 'www-authenticate': 'Basic realm="fffleet"' } : {}) },
    body: { error, error_description: description },
  };
}

/**
 * Client side: gets tokens from an orchestrator (`url`, its /v1/auth/token) or from any OAuth2 token endpoint (`tokenUrl`,
 * optionally with a `resource` indicator, RFC 8707) and refreshes them before they expire.
 * @returns {{ get: (opts?: { refresh?: boolean }) => Promise<string> }}
 */
export function createTokenProvider({ url, tokenUrl, resource, clientId, clientSecret, scope, fetch: f = globalThis.fetch, timeoutMs = 10000 }) {
  let token = null;
  let expiresAt = 0;
  let pending = null;
  async function fetchToken() {
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, ...(scope ? { scope } : {}), ...(resource ? { resource } : {}) });
    const res = await f(tokenUrl ?? `${url.replace(/\/+$/, '')}/v1/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.access_token) {
      throw new FleetError(res.status === 401 ? 'UNAUTHORIZED' : 'LOGIN_FAILED', `login as ${clientId} failed: ${json?.error_description ?? json?.error ?? `HTTP ${res.status}`}`, { status: res.status });
    }
    token = json.access_token;
    // Refresh when 80% of the lifetime has passed.
    expiresAt = Date.now() + (json.expires_in ?? 3600) * 800;
    return token;
  }
  return {
    async get({ refresh = false } = {}) {
      if (!refresh && token && Date.now() < expiresAt) return token;
      pending ??= fetchToken().finally(() => (pending = null));
      return pending;
    },
  };
}
