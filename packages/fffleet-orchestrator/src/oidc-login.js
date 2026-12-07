// Dashboard login through a standards-compliant OIDC issuer (authorization code + PKCE). Off unless configured.
// The issuer's id_token proves who logs in; the orchestrator then mints its own short-lived token whose scopes come
// from the user's group claim. Nothing here is specific to any deployment: issuer, client and group names are config.
import { createHash, createPublicKey, randomBytes, verify as verifySig } from 'node:crypto';
import { SCOPES } from 'fffleet';

const LEEWAY_S = 30;
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 1000;
const JWKS_TTL_MS = 10 * 60 * 1000;
export const OIDC_SUB_PREFIX = 'oidc:';

const b64url = buf => Buffer.from(buf).toString('base64url');
const randomString = () => b64url(randomBytes(32));

/**
 * Parses "group=scope,group2=scope2" into a Map. Scopes must be fffleet scopes (jobs, metrics, admin, ...).
 * @returns {Map<string, string>}
 */
export function parseGroupMap(spec) {
  const map = new Map();
  if (!spec) return map;
  const entries = spec instanceof Map ? [...spec] : (typeof spec === 'object' ? Object.entries(spec) : String(spec).split(',').map(p => p.split('=').map(x => x.trim())));
  for (const [group, scope] of entries) {
    if (!group || !SCOPES.includes(scope)) throw new Error(`OIDC group map: "${group}=${scope}" must map to one of ${SCOPES.join(', ')}`);
    map.set(group, scope);
  }
  return map;
}

/**
 * @param {object} opts
 * @param {string} opts.issuer            Exact `iss` of the issuer; discovery is read from `<issuer>/.well-known/openid-configuration`.
 * @param {string} opts.clientId
 * @param {string} opts.clientSecret
 * @param {string} opts.redirectUri       This orchestrator's callback URL, e.g. https://host/fleet/v1/auth/oidc/callback.
 * @param {string} [opts.uiUrl]           Where the browser goes after login; the token is passed in the URL fragment.
 * @param {string} [opts.scopes]          Scopes requested from the issuer. Must include openid.
 * @param {string} [opts.groupsClaim]     ID-token claim with the user's groups.
 * @param {string | object | Map} [opts.groupMap]  Group name to fffleet scope (see parseGroupMap).
 * @param {'basic' | 'post'} [opts.tokenAuth]    How the client authenticates at the token endpoint.
 * @param {{ sign: (claims: {sub: string, scope: string[]}) => string }} opts.signer  The orchestrator's token signer.
 * @param {typeof globalThis.fetch} [opts.fetch]
 * @param {() => number} [opts.now]
 */
export function createOidcLogin({
  issuer, clientId, clientSecret, redirectUri, uiUrl = null, scopes = 'openid profile', groupsClaim = 'groups',
  groupMap = null, tokenAuth = 'basic', signer, fetch: f = globalThis.fetch, now = () => Date.now(),
}) {
  if (!issuer || !clientId || !clientSecret || !redirectUri) throw new Error('OIDC login needs issuer, clientId, clientSecret and redirectUri');
  if (!scopes.split(/\s+/).includes('openid')) throw new Error('OIDC login scopes must include openid');
  if (tokenAuth !== 'basic' && tokenAuth !== 'post') throw new Error('OIDC login tokenAuth must be basic or post');
  const groups = parseGroupMap(groupMap);
  const ui = uiUrl ?? redirectUri.replace(/\/v1\/auth\/oidc\/callback$/, '/ui/');
  /** @type {Map<string, { verifier: string, nonce: string, expires: number }>} */
  const pending = new Map();
  let discovery = null;
  let discoveryAt = 0;
  let jwks = null;
  let jwksAt = 0;

  async function getJson(url, init) {
    const res = await f(url, init);
    if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
    return res.json();
  }

  async function getDiscovery() {
    if (discovery && now() - discoveryAt < JWKS_TTL_MS) return discovery;
    const doc = await getJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    if (doc.issuer !== issuer) throw new Error(`discovery issuer "${doc.issuer}" is not the configured issuer`);
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) throw new Error('discovery document lacks endpoints');
    discovery = doc;
    discoveryAt = now();
    return doc;
  }

  async function publicKey(kid) {
    if (!jwks || now() - jwksAt >= JWKS_TTL_MS || !jwks.has(kid)) {
      const doc = await getDiscovery();
      const set = await getJson(doc.jwks_uri);
      jwks = new Map((set.keys ?? []).filter(k => k.kid).map(k => [k.kid, k]));
      jwksAt = now();
    }
    const jwk = jwks.get(kid);
    return jwk ? createPublicKey({ key: jwk, format: 'jwk' }) : null;
  }

  /** Checks an id_token: signature (RS256 or EdDSA), iss, aud, exp, nonce. Returns its claims or null. */
  async function verifyIdToken(jwt, nonce) {
    const parts = String(jwt).split('.');
    if (parts.length !== 3) return null;
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!['RS256', 'EdDSA'].includes(header.alg) || typeof header.kid !== 'string') return null;
    const key = await publicKey(header.kid);
    if (!key) return null;
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2], 'base64url');
    let ok = false;
    try {
      ok = header.alg === 'EdDSA' ? verifySig(null, data, key, sig) : verifySig('sha256', data, key, sig);
    } catch {
      ok = false;
    }
    if (!ok) return null;
    const t = Math.floor(now() / 1000);
    if (claims.iss !== issuer || typeof claims.sub !== 'string' || claims.sub === '') return null;
    if (![].concat(claims.aud ?? []).includes(clientId)) return null;
    if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < t) return null;
    if (claims.nonce !== nonce) return null;
    return claims;
  }

  function prunePending() {
    const t = now();
    for (const [state, p] of pending) if (p.expires < t) pending.delete(state);
  }

  /** Starts a login: returns the URL to send the browser to, or null when too many logins are pending. */
  async function start() {
    prunePending();
    if (pending.size >= MAX_PENDING) return null;
    const doc = await getDiscovery();
    const state = randomString();
    const nonce = randomString();
    const verifier = randomString();
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    pending.set(state, { verifier, nonce, expires: now() + STATE_TTL_MS });
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: scopes,
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
    }).toString();
    return url.href;
  }

  /** Completes a login from the callback's query. Returns { ok, location } with the UI URL to redirect to. */
  async function finish(query) {
    const fail = code => ({ ok: false, location: `${ui}#oidc_error=${encodeURIComponent(code)}` });
    const state = query.get('state');
    const entry = state ? pending.get(state) : null;
    if (state) pending.delete(state);
    if (!entry || entry.expires < now()) return fail('expired_or_unknown_state');
    if (query.get('error')) return fail(String(query.get('error')).slice(0, 64));
    const code = query.get('code');
    if (!code) return fail('missing_code');
    const doc = await getDiscovery();
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: entry.verifier });
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (tokenAuth === 'basic') {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
    } else {
      body.set('client_id', clientId);
      body.set('client_secret', clientSecret);
    }
    const res = await f(doc.token_endpoint, { method: 'POST', body, headers });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.id_token) return fail('token_exchange_failed');
    const claims = await verifyIdToken(json.id_token, entry.nonce);
    if (!claims) return fail('invalid_id_token');
    const raw = claims[groupsClaim];
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
    const granted = new Set(list.map(g => groups.get(g)).filter(Boolean));
    if (granted.size === 0) return fail('no_access');
    const token = signer.sign({ sub: `${OIDC_SUB_PREFIX}${claims.sub}`, scope: [...granted] });
    return { ok: true, location: `${ui}#token=${encodeURIComponent(token)}` };
  }

  return { start, finish, verifyIdToken, ui };
}
