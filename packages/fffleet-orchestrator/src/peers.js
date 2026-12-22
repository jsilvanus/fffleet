// Peer federation: find other orchestrators, read what they can take, and relay a job this one cannot place now.
// Off unless `peers` is configured. A peer is another fffleet orchestrator reached over HTTP with a bearer token.
// Discovery (optional) is an injected async function returning peers, so this file names no catalogue.
// A relayed job is never relayed again: the header `x-fffleet-via` lists the orchestrators it has passed through.

import { createTokenProvider, implicitRequirements, satisfies } from 'fffleet';

export const VIA_HEADER = 'x-fffleet-via';
const ID = /^[a-z0-9_.-]{1,64}$/i;
const DEFAULT_CAPS_TTL_MS = 60_000;
const FAIL_TTL_MS = 10_000;
const CALL_TIMEOUT_MS = 5000;

/** @returns {{ id: string, url: string, token: string | null }[]} */
export function normalizePeers(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('peers must be a list');
  const seen = new Set();
  return list.map((p, i) => {
    if (!p || typeof p !== 'object') throw new Error(`peers[${i}] must be a mapping`);
    if (!ID.test(p.id ?? '')) throw new Error(`peers[${i}].id must match [a-z0-9_.-]{1,64}`);
    if (typeof p.url !== 'string' || !/^https?:\/\//.test(p.url)) throw new Error(`peers[${i}].url must be an http(s) URL`);
    if (seen.has(p.id)) throw new Error(`peers[${i}].id "${p.id}" is listed twice`);
    seen.add(p.id);
    if (p.audience !== undefined && (typeof p.audience !== 'string' || !p.audience)) throw new Error(`peers[${i}].audience must be a non-empty string`);
    return { id: p.id, url: p.url.replace(/\/+$/, ''), token: p.token ?? null, audience: p.audience ?? null };
  });
}

/**
 * @param {object} opts
 * @param {string} opts.selfId                 This orchestrator's id; never relayed to itself.
 * @param {object[]} [opts.peers]              Static peers: { id, url, token }.
 * @param {() => Promise<object[]>} [opts.discover]  Optional: returns more peers (same shape), e.g. from a service catalogue.
 * @param {number} [opts.capsTtlMs]
 * @param {object} [opts.auth]                 Tunnus client-credentials for peer calls: { tokenUrl, clientId, clientSecret, scope?, fetch? }.
 *   A peer without a static token gets one minted for its resource (its `audience`, else its URL). Scope defaults to fleet:submit.
 * @param {typeof globalThis.fetch} [opts.fetch]
 * @param {(msg: string) => void} [opts.log]
 */
export function createPeers({ selfId, peers = [], discover = null, capsTtlMs = DEFAULT_CAPS_TTL_MS, auth = null, fetch: f = globalThis.fetch, log = () => {} }) {
  if (!selfId || !ID.test(selfId)) throw new Error('peers need a selfId matching [a-z0-9_.-]{1,64}');
  let known = normalizePeers(peers);
  /** @type {Map<string, { at: number, ttl: number, caps: object | null }>} */
  const capCache = new Map();

  // One token provider per resource, so each peer's token is minted for, and only valid at, that peer.
  const providers = new Map();
  const tokenFor = async peer => {
    if (peer.token) return peer.token;
    if (!auth) return null;
    const resource = peer.audience ?? peer.url;
    if (!providers.has(resource)) {
      providers.set(resource, createTokenProvider({
        tokenUrl: auth.tokenUrl, clientId: auth.clientId, clientSecret: auth.clientSecret,
        scope: auth.scope ?? 'fleet:submit', resource, fetch: auth.fetch,
      }));
    }
    return providers.get(resource).get();
  };
  const headers = async (peer, extra = {}) => {
    const t = await tokenFor(peer);
    return { ...extra, ...(t ? { authorization: `Bearer ${t}` } : {}) };
  };

  async function refresh() {
    if (!discover) return;
    try {
      const found = normalizePeers(await discover()).filter(p => p.id !== selfId);
      const byId = new Map(known.map(p => [p.id, p]));
      for (const p of found) byId.set(p.id, { ...byId.get(p.id), ...p });
      known = [...byId.values()].filter(p => p.id !== selfId);
    } catch (err) {
      log(`peer discovery failed, keeping ${known.length} known peer(s): ${err.message}`);
    }
  }

  /** The peer's capabilities (GET /v1/capabilities), cached. null when it cannot be reached. */
  async function capabilities(peer) {
    const now = Date.now();
    const hit = capCache.get(peer.id);
    if (hit && now - hit.at < hit.ttl) return hit.caps;
    let caps = null;
    try {
      const res = await f(`${peer.url}/v1/capabilities`, { headers: await headers(peer), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      if (res.ok) caps = await res.json();
    } catch {
      caps = null;
    }
    capCache.set(peer.id, { at: now, ttl: caps ? capsTtlMs : FAIL_TTL_MS, caps });
    return caps;
  }

  /** True when the peer's capabilities cover the job and it reports a free slot in the job's class. */
  function canTake(caps, spec) {
    if (!caps) return false;
    const need = [...implicitRequirements(spec), ...(spec.requires ?? [])];
    if (!satisfies(new Set(caps.capabilities ?? []), need)) return false;
    const pools = caps.slots ?? {};
    const pool = pools[spec.class] ? spec.class : 'default';
    const p = pools[pool];
    return Boolean(p) && p.total - p.used > 0;
  }

  /** The best peer for a job now: the one with the most free slots. null when none can take it. */
  async function findFor(spec) {
    await refresh();
    let best = null;
    let bestFree = 0;
    for (const peer of known) {
      const caps = await capabilities(peer);
      if (!canTake(caps, spec)) continue;
      const pools = caps.slots;
      const p = pools[spec.class] ?? pools.default;
      const free = p.total - p.used;
      if (free > bestFree) {
        best = peer;
        bestFree = free;
      }
    }
    return best;
  }

  /** POST the job to the peer. Returns { ok, status, body }; a refusal (409 PEER_FULL) is not an error to the caller. */
  async function relay(spec, peer, viaIds) {
    try {
      const res = await f(`${peer.url}/v1/peer/jobs`, {
        method: 'POST',
        headers: await headers(peer, { 'content-type': 'application/json', [VIA_HEADER]: [...viaIds, selfId].join(',') }),
        body: JSON.stringify(spec),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, body };
    } catch (err) {
      return { ok: false, status: 0, body: { error: { code: 'PEER_UNREACHABLE', message: err.message } } };
    }
  }

  /** The peer's view of one job, or null when it does not know it. Throws when the peer cannot be reached. */
  async function fetchJob(peer, id) {
    const res = await f(`${peer.url}/v1/jobs/${encodeURIComponent(id)}`, { headers: await headers(peer), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function cancelJob(peer, id) {
    const res = await f(`${peer.url}/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE', headers: await headers(peer), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  }

  return {
    selfId,
    peerIds: () => known.map(p => p.id),
    refresh,
    capabilities,
    findFor,
    relay,
    fetchJob,
    cancelJob,
  };
}

export const PEER_LIMITS = { pollMs: 1000, unreachableMs: 120_000 };

/**
 * A discovery function for a service catalogue (Tunnus public catalogue: GET <base>/api/v1/discovery?type=&environment=).
 * Each listed service with an endpoint_url becomes a peer. The catalogue holds no secrets, so `token` (optional) is
 * given to every discovered peer. Without it, discovered peers answer 401 and jobs stay queued here.
 * The response shape is accepted as either a bare array or { services: [...] }.
 */
export function createCatalogueDiscovery({ baseUrl, type = 'fleet', environment = null, token = null, fetch: f = globalThis.fetch }) {
  if (!baseUrl) throw new Error('catalogue discovery needs a baseUrl');
  const base = baseUrl.replace(/\/+$/, '');
  return async () => {
    const qs = new URLSearchParams({ type });
    if (environment) qs.set('environment', environment);
    const res = await f(`${base}/api/v1/discovery?${qs}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`catalogue answered HTTP ${res.status}`);
    const body = await res.json();
    const services = Array.isArray(body) ? body : (body.services ?? []);
    return services
      .filter(s => s && typeof s.id === 'string' && typeof s.endpoint_url === 'string')
      .map(s => ({ id: s.id.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 64), url: s.endpoint_url, token }));
  };
}
