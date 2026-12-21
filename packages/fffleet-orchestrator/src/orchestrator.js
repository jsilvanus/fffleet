import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createAutoscaler } from './autoscaler.js';
import { normalizePlacement, preferenceFor } from './placement.js';
import { createProviders } from './providers/index.js';
import { openSqliteJobStore } from './job-store.js';
import { serveUi } from './ui.js';
import { createOidcLogin, OIDC_SUB_PREFIX } from './oidc-login.js';
import { createDiscoveryRegistration } from './discovery-register.js';
import { createPeers, PEER_LIMITS, VIA_HEADER } from './peers.js';
import { authorizedKeysText, openTunnelRegistry } from './tunnels.js';
import { randomUUID } from 'node:crypto';
import { FleetError, JobRecord, createTokenProvider, byPriority, canonicalJson, followJobEvents, implicitRequirements, normalizeKinds, normalizeSlots, parseSpec, pruneFinished, resolveVariant, satisfies } from 'fffleet';
import {
  Registry, allowed, checkBearer, close, createApiHandler, createAuthenticator, createClientStore, createTokenSigner, createTokenVerifier,
  bearerOf, createExternalIssuer, getStream, issueToken, jobMetrics, listen, loadSigningKey, principal, processMetrics, readBody, readJson, send, sendError,
} from 'fffleet/server';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const REDISPATCH_DELAY_MS = 500;

/** A redirect that keeps the body out of the response; the login token travels only in the Location fragment. */
function redirectTo(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
}

/**
 * The orchestrator: one job API in front of many workers. It queues jobs by priority, sends each
 * to a worker with a free slot in the job's class and the capabilities it requires, relays the
 * worker's events, and fails jobs whose worker stops sending heartbeats.
 *
 * Jobs are kept in memory. With `stateFile` (or a `store`) they are also saved, and a restart brings them back:
 * queued jobs go back in the queue, running batch jobs are picked up again when their worker reports them
 * (or fail with ORCHESTRATOR_RESTARTED after `adoptGraceMs`), and stream jobs fail, since the client's
 * connection to them is gone.
 *
 * @param {object} [opts]
 * @param {number} [opts.port]
 * @param {string} [opts.host]
 * @param {string | null} [opts.token]          Static bearer token with full (admin) access.
 * @param {string | object[] | null} [opts.clients]  Apps that may log in: a clients file path, or a list of { id, secretHash, scopes }.
 * @param {import('node:crypto').KeyObject | string | null} [opts.signingKey]  Ed25519 key for tokens (KeyObject or PEM).
 * @param {string | null} [opts.signingKeyFile] Where the signing key is kept; created when missing. Without it tokens die with the process.
 * @param {number} [opts.tokenTtlSeconds]
 * @param {object[]} [opts.placement]            Worker preference rules by job type, kind or class (see placement.js and the README).
 * @param {{ publicUrl: string | null, autoscale: object, pools: object[] } | null} [opts.scaling]  Where to start more workers (see loadConfig). Without it the pool is whatever registers.
 * @param {Record<string, object>} [opts.providers]   Provider instances by pool name, replacing the built-in ones (tests).
 * @param {Buffer | string | null} [opts.joinKey]    Key the workers' join secrets derive from. Default: the signing key's file contents, else random.
 * @param {object | null} [opts.oidc]          Tokens from an external OIDC issuer (service tokens): { issuer, jwksUrl, audience, scopes?, workerIdPrefix?, dispatch?, fetch? }.
 *   `audience` is this orchestrator's resource identifier. `scopes` maps external scope names to jobs/worker/dispatch/admin/metrics (default fleet:submit, fleet:work, fleet:dispatch, fleet:admin, fleet:metrics).
 *   `workerIdPrefix`: a worker token may also register ids that start with it (otherwise the id must equal the token's `sub`).
 *   `dispatch`: { tokenUrl, clientId, clientSecret, resource, scope? } the orchestrator logs in with to call workers that did not register with a long-lived secret; `resource` is the workers' audience.
 * @param {object | null} [opts.tunnel]         Worker tunnels (see README "Workers behind NAT"): { enrollToken, host, sshPort, user, bind, ports, keyTtlMs, hostKeys, sshdToken }.
 *   `enrollToken` admits new workers; `host` is the sshd host they connect to; `bind` is the address the tunnels listen on there.
 *   `sshdToken` is the static bearer of the sshd helpers (`tunnel` scope only, the two helper endpoints only).
 * @param {string | null} [opts.workerToken]    Bearer token workers register with; also sent to workers.
 * @param {number} [opts.heartbeatTimeoutMs]    A worker silent this long is dropped and its jobs fail.
 * @param {number} [opts.sweepMs]
 * @param {number} [opts.maxQueued]
 * @param {number} [opts.keepFinished]          Finished jobs remembered for status and idempotency.
 * @param {number} [opts.lostJobGraceMs]        How long a dispatched job may be missing from a heartbeat.
 * @param {string | null} [opts.stateFile]       SQLite file to save jobs in (needs Node 22.13+). Without it a restart forgets the jobs.
 * @param {{ save(job: JobRecord): void, loadAll(): object[], prune(keep: number): void, close(): void } | null} [opts.store]  A job store of your own, instead of `stateFile`.
 * @param {number} [opts.adoptGraceMs]          After a restart, how long a running job waits for its worker to report it.
 * @param {number} [opts.dispatchCooldownMs]    How long a worker that answered a dispatch with 5xx gets no new jobs.
 * @param {boolean} [opts.ui=true]              Serve the dashboard at /ui/ (static files; the data needs a token).
 * @param {(msg: string) => void} [opts.log]
 */
export function createOrchestrator({
  port = 5000,
  host = '0.0.0.0',
  token = null,
  clients = null,
  signingKey = null,
  signingKeyFile = null,
  tokenTtlSeconds = 3600,
  scaling = null,
  placement: placementRules = [],
  providers: providerOverrides = {},
  joinKey = null,
  oidc = null,
  oidcLogin: loginOptions = null,
  discovery: discoveryOptions = null,
  peers: peersOptions = null,
  workerToken = null,
  heartbeatTimeoutMs = 15000,
  sweepMs = 1000,
  maxQueued = 1000,
  keepFinished = 1000,
  lostJobGraceMs = 10000,
  dispatchCooldownMs = 5000,
  stateFile = null,
  store = null,
  adoptGraceMs = 30000,
  ui = true,
  tunnel = null,
  log = () => {},
} = {}) {
  const placement = normalizePlacement(placementRules);
  const tunnelConfig = { host: null, sshPort: 22, user: 'fftunnel', bind: '127.0.0.1', hostKeys: [], enrollToken: null, sshdToken: null, ...(tunnel ?? {}) };
  // The sshd helpers' static credential (see helperAllowed). It must not equal any other secret, so it can never open the job or worker API.
  const sshdToken = tunnelConfig.sshdToken || null;
  if (sshdToken && [token, workerToken, tunnelConfig.enrollToken].some(other => other && other.length === sshdToken.length && timingSafeEqual(Buffer.from(other), Buffer.from(sshdToken)))) {
    throw new Error('the tunnel sshd token (FFFLEET_TUNNEL_TOKEN) must differ from FFFLEET_TOKEN, FFFLEET_WORKER_TOKEN and FFFLEET_ENROLL_TOKEN');
  }
  /** Tunnel enrolments (tunnels.js). Opened in start(), before the HTTP server listens. */
  let tunnels = null;
  /** @type {Map<string, Worker>} */
  const workers = new Map();
  /** @type {Map<string, Job>} */
  const jobs = new Map();
  /** @type {Job[]} */
  const queue = [];
  /** Jobs restored as running, waiting for their worker to report them. */
  const adopting = new Map();
  let jobStore = store;
  const lastSaved = new WeakMap();
  let server = null;
  let url = null;
  let sweeper = null;
  let pumpTimer = null;

  // The key the workers' join secrets derive from: stable across restarts only when the signing key is a file.
  const signingKeyBytes = () => {
    try {
      return signingKeyFile ? readFileSync(signingKeyFile) : null;
    } catch {
      return null;
    }
  };
  const clientStore = createClientStore(clients);
  const signer = createTokenSigner({ privateKey: signingKey ?? loadSigningKey(signingKeyFile), ttlSeconds: tokenTtlSeconds });
  const external = oidc ? createExternalIssuer({ issuer: oidc.issuer, jwksUrl: oidc.jwksUrl, audience: oidc.audience, scopes: oidc.scopes, fetch: oidc.fetch }) : null;
  // Dashboard login through an OIDC issuer (off unless loginOptions is set). Its tokens are signed by this signer, sub "oidc:<sub>".
  const oidcLogin = loginOptions ? createOidcLogin({ ...loginOptions, signer }) : null;
  // Optional catalogue self-registration (off unless discoveryOptions is set). See discovery-register.js.
  const discovery = discoveryOptions ? createDiscoveryRegistration({ log, ...discoveryOptions }) : null;
  // Peer federation (off unless peersOptions is set). See peers.js. A job this orchestrator cannot place now is relayed once.
  const peerNet = peersOptions ? createPeers({ log, ...peersOptions }) : null;
  const authenticateBase = createAuthenticator({
    token,
    verify: clientStore || oidcLogin ? createTokenVerifier({ getKey: kid => (kid === signer.kid ? signer.publicKey : null) }) : null,
    isActive: sub => (clientStore?.has(sub) ?? false) || (oidcLogin !== null && sub.startsWith(OIDC_SUB_PREFIX)),
    external,
  });
  // Open mode: no token, no clients file and no issuer, so every request is admin. The sshd helpers still need their token then.
  const authOpen = !token && !clientStore && !oidc && !oidcLogin;
  // The sshd token authenticates as the `tunnel` scope only, so it is refused everywhere but the two helper endpoints.
  const authenticateRaw = async req => (sshdToken && checkBearer(req, sshdToken) ? principal('tunnel-sshd', ['tunnel']) : authenticateBase(req));
  // A client id that exists in the clients file and also comes with a token from the issuer would share jobs: say so once.
  const warnedIds = new Set();
  const authenticate = async req => {
    const who = await authenticateRaw(req);
    if (who && external && clientStore?.has(who.sub) && !warnedIds.has(who.sub)) {
      const given = bearerOf(req);
      if (given && given.split('.').length === 3 && token !== given) {
        try {
          if (JSON.parse(Buffer.from(given.split('.')[1], 'base64url').toString('utf8')).iss === external.issuer) {
            warnedIds.add(who.sub);
            log(`client id "${who.sub}" exists in the clients file and in the external issuer: both owners are the same, so they share jobs`);
          }
        } catch {
          // Not our concern here; the token was already accepted.
        }
      }
    }
    return who;
  };
  // The orchestrator calls workers that registered with an issuer token (which expires) with its own dispatch token.
  const dispatchLogin = oidc?.dispatch ? createTokenProvider({ tokenUrl: oidc.dispatch.tokenUrl, resource: oidc.dispatch.resource, clientId: oidc.dispatch.clientId, clientSecret: oidc.dispatch.clientSecret, scope: oidc.dispatch.scope ?? 'fleet:dispatch', fetch: oidc.fetch }) : null;
  let dispatchToken = null;
  let dispatchTimer = null;
  async function refreshDispatchToken() {
    if (!dispatchLogin) return;
    try {
      dispatchToken = await dispatchLogin.get();
    } catch (err) {
      log(`dispatch login failed: ${err.message}`);
    }
  }
  const workerIdAllowed = (who, id) => who.sub === id || (oidc?.workerIdPrefix ? id.startsWith(oidc.workerIdPrefix) : false);

  let autoscaler = null;
  const registry = new Registry();
  processMetrics(registry);
  const jobStats = jobMetrics(registry, () => jobs.values());
  const m = {
    info: registry.gauge('fffleet_build_info', 'Version of this fffleet process.', ['role', 'version']),
    workerSlots: registry.gauge('fffleet_worker_slots', 'Slots per worker and pool.', ['worker', 'pool']),
    workerUsed: registry.gauge('fffleet_worker_slots_used', 'Slots in use per worker and pool.', ['worker', 'pool']),
    workerAge: registry.gauge('fffleet_worker_heartbeat_age_seconds', 'Seconds since the worker last registered or sent a heartbeat.', ['worker']),
    workerDraining: registry.gauge('fffleet_worker_draining', '1 while the worker is drained.', ['worker']),
    workerCooldown: registry.gauge('fffleet_worker_cooldown', '1 while the worker gets no new jobs after a failed dispatch.', ['worker']),
    workers: registry.gauge('fffleet_workers', 'Registered workers.'),
    queued: registry.gauge('fffleet_queue_length', 'Jobs waiting for a worker, by class.', ['class']),
    dispatchFailures: registry.counter('fffleet_dispatch_failures_total', 'Dispatches a worker did not accept.', ['worker', 'reason']),
    workersLost: registry.counter('fffleet_workers_lost_total', 'Workers dropped after missing their heartbeats.'),
    tokensIssued: registry.counter('fffleet_auth_tokens_issued_total', 'Tokens issued, by client.', ['client']),
    loginFailures: registry.counter('fffleet_auth_login_failures_total', 'Token requests refused, by OAuth2 error.', ['error']),
  };
  m.info.set({ role: 'orchestrator', version: VERSION }, 1);
  const scaleMetrics = {
    instances: registry.gauge('fffleet_autoscaler_instances', 'Workers the autoscaler manages, by pool and state.', ['pool', 'state']),
    creates: registry.counter('fffleet_autoscaler_creates_total', 'Workers the autoscaler tried to start.', ['pool', 'result']),
    destroys: registry.counter('fffleet_autoscaler_destroys_total', 'Workers the autoscaler removed, by reason.', ['pool', 'reason']),
  };
  registry.collect(() => {
    for (const g of [m.workerSlots, m.workerUsed, m.workerAge, m.workerDraining, m.workerCooldown, m.queued]) g.reset();
    const now = Date.now();
    for (const w of workers.values()) {
      for (const [pool, total] of Object.entries(w.slots)) {
        m.workerSlots.set({ worker: w.id, pool }, total);
        m.workerUsed.set({ worker: w.id, pool }, w.used[pool] ?? 0);
      }
      m.workerAge.set({ worker: w.id }, (now - w.lastSeen) / 1000);
      m.workerDraining.set({ worker: w.id }, w.draining ? 1 : 0);
      m.workerCooldown.set({ worker: w.id }, w.cooldownUntil > now ? 1 : 0);
    }
    m.workers.set({}, workers.size);
    for (const job of queue) m.queued.inc({ class: job.spec.class });
  });

  /**
   * @typedef {{ id: string, url: string, slots: Record<string, number>, used: Record<string, number>, kinds: string[], token: string | null,
   *   capabilities: Set<string>, version: string | null, lastSeen: number, draining: boolean, cooldownUntil: number, jobs: Set<string> }} Worker
   * @typedef {JobRecord & { worker?: Worker | null, pool?: string, follow?: AbortController, assignedAt?: number, released?: boolean }} Job
   */

  // A worker is called with the secret it registered with (the shared worker token or its own join secret),
  // else with the dispatch token, else with the shared worker token.
  const workerHeaders = (worker, extra = {}) => {
    const t = worker?.token ?? (dispatchToken || workerToken);
    return { ...extra, ...(t ? { authorization: `Bearer ${t}` } : {}) };
  };

  function poolFor(worker, cls) {
    return worker.slots[cls] !== undefined ? cls : 'default';
  }

  function fits(worker, job) {
    if (worker.draining || worker.cooldownUntil > Date.now()) return false;
    if (!worker.kinds.includes(job.spec.kind)) return false;
    const pool = poolFor(worker, job.spec.class);
    const total = worker.slots[pool] ?? 0;
    return total > 0 && (worker.used[pool] ?? 0) < total
      && satisfies(worker.capabilities, implicitRequirements(specFor(job, worker).spec)) && satisfies(worker.capabilities, job.spec.requires);
  }

  /** The spec a worker gets: the job's variant for that worker, or the base spec. */
  function specFor(job, worker) {
    return resolveVariant(job.spec, { workerId: worker.id, capabilities: worker.capabilities });
  }

  function load(worker) {
    const total = Object.values(worker.slots).reduce((a, b) => a + b, 0) || 1;
    return Object.values(worker.used).reduce((a, b) => a + b, 0) / total;
  }

  function pump() {
    for (const job of [...queue]) {
      const preference = preferenceFor(placement, job.spec);
      const rank = w => { const i = preference.workers.indexOf(w.id); return i < 0 ? Infinity : i; };
      const candidates = [...workers.values()]
        .filter(w => fits(w, job) && (!preference || preference.others || preference.workers.includes(w.id)))
        .sort((a, b) => (preference ? (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1) : 0) || load(a) - load(b));
      if (!candidates.length) continue;
      queue.splice(queue.indexOf(job), 1);
      dispatch(job, candidates[0]);
    }
  }

  function schedulePump(delay = 0) {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      pump();
    }, delay);
    pumpTimer.unref?.();
  }

  function persist(job, event = null) {
    if (!jobStore) return;
    // Progress arrives every second or so per job; the state changes are what a restart needs.
    const now = Date.now();
    if (event && !job.final && event.progress && event.state === lastSaved.get(job)?.state && now - (lastSaved.get(job)?.at ?? 0) < 1000) return;
    try {
      jobStore.save(job);
      lastSaved.set(job, { state: job.state, at: now });
    } catch (err) {
      log(`could not save job ${job.id}: ${err.message}`);
    }
  }

  function track(job) {
    job.emitter.on('event', e => persist(job, e));
    persist(job);
  }

  function restore() {
    const now = Date.now();
    let queued = 0;
    let running = 0;
    let finished = 0;
    for (const saved of jobStore.loadAll()) {
      if (!saved?.spec?.id || jobs.has(saved.spec.id)) continue;
      const job = /** @type {Job} */ (JobRecord.restore(saved.spec, saved));
      jobs.set(job.id, job);
      if (job.final) {
        finished++;
        track(job);
        continue;
      }
      jobStats.track(job);
      track(job);
      if (job.state === 'queued') {
        enqueue(job);
        queued++;
      } else if (job.spec.kind === 'stream') {
        job.push({ state: 'failed', error: { code: 'ORCHESTRATOR_RESTARTED', message: 'the orchestrator restarted; a stream job cannot be picked up again' } });
      } else {
        adopting.set(job.id, { job, deadline: now + adoptGraceMs });
        running++;
      }
    }
    log(`restored ${queued} queued, ${running} running and ${finished} finished jobs from the state file`);
  }

  /** A restored job whose worker reported it again: attach to it like a fresh dispatch that already succeeded. */
  function adopt(job, worker) {
    const pool = poolFor(worker, job.spec.class);
    worker.used[pool] = (worker.used[pool] ?? 0) + 1;
    worker.jobs.add(job.id);
    job.worker = worker;
    job.pool = pool;
    job.released = false;
    job.assignedAt = Date.now();
    log(`job ${job.id} picked up again on worker ${worker.id}`);
    follow(job, worker);
    if (job.cancelWanted) backend.cancel(job.id);
  }

  function enqueue(job) {
    queue.push(job);
    queue.sort(byPriority);
  }

  /** True when some local worker could start the job right now (kind, capabilities and a free slot). */
  function localCanPlaceNow(spec) {
    return [...workers.values()].some(w => fits(w, { spec }));
  }

  /** Relay a job to a peer that can take it now; queue it here when no peer can. The returned promise is the submit result. */
  async function placeOnPeerOrQueue(job) {
    job.placing = true;
    let peer = null;
    let out = null;
    try {
      peer = await peerNet.findFor(job.spec);
      if (peer) {
        out = await peerNet.relay(job.spec, peer, []);
        if (!out.ok) log(`peer ${peer.id} did not take job ${job.id} (HTTP ${out.status} ${out.body?.error?.code ?? ''}); queuing locally`);
      }
    } finally {
      job.placing = false;
    }
    if (peer && out?.ok) {
      job.peer = peer;
      job.push({ state: 'assigned', workerId: `peer:${peer.id}`, variant: null });
      if (job.cancelWanted) cancelOnPeer(job);
      else followPeer(job);
    } else if (!job.final) {
      enqueue(job);
      pump();
    }
    return { created: true, queued: !job.peer && queue.includes(job), job: job.snapshot() };
  }

  /** Mirror the peer's job into the local record until it ends. Gives up after PEER_LIMITS.unreachableMs without an answer. */
  function followPeer(job) {
    let unreachableSince = null;
    const tick = async () => {
      if (job.final) return;
      try {
        const snap = await peerNet.fetchJob(job.peer, job.id);
        unreachableSince = null;
        if (!snap) {
          job.push({ state: 'failed', error: { code: 'PEER_LOST', message: `peer ${job.peer.id} no longer knows the job` } });
          return;
        }
        const progressChanged = snap.progress && JSON.stringify(snap.progress) !== JSON.stringify(job.progress);
        if (snap.state !== job.state || progressChanged) {
          job.push({
            state: snap.state,
            ...(snap.progress ? { progress: snap.progress } : {}),
            ...(snap.exitCode !== undefined ? { exitCode: snap.exitCode } : {}),
            ...(snap.error ? { error: snap.error } : {}),
            ...(snap.outputs ? { outputs: snap.outputs } : {}),
            ...(snap.stderrTail ? { stderrTail: snap.stderrTail } : {}),
          });
        }
      } catch (err) {
        unreachableSince ??= Date.now();
        if (Date.now() - unreachableSince > PEER_LIMITS.unreachableMs) {
          job.push({ state: 'failed', error: { code: 'PEER_UNREACHABLE', message: `peer ${job.peer.id} unreachable: ${err.message}` } });
          return;
        }
      }
      if (!job.final) {
        const t = setTimeout(tick, PEER_LIMITS.pollMs);
        t.unref?.();
      }
    };
    tick();
  }

  /** Cancel the job on the peer that holds it. The local record ends cancelled either way. */
  async function cancelOnPeer(job) {
    try {
      await peerNet.cancelJob(job.peer, job.id);
    } catch (err) {
      log(`cancel of ${job.id} on peer ${job.peer.id} failed: ${err.message}`);
      job.push({ state: 'cancelled', error: { code: 'CANCELLED', message: `cancelled (peer ${job.peer.id} unreachable: ${err.message})` } });
    }
  }

  async function dispatch(job, worker) {
    const pool = poolFor(worker, job.spec.class);
    worker.used[pool] = (worker.used[pool] ?? 0) + 1;
    worker.jobs.add(job.id);
    job.worker = worker;
    job.pool = pool;
    job.released = false;
    job.assignedAt = Date.now();
    const { spec, variant } = specFor(job, worker);
    job.push({ state: 'assigned', workerId: worker.id, variant });

    let res;
    try {
      res = await fetch(`${worker.url}/v1/jobs`, {
        method: 'POST',
        headers: workerHeaders(worker, { 'content-type': 'application/json' }),
        body: JSON.stringify(spec),
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      log(`dispatch of ${job.id} to ${worker.id} failed: ${err.message}; dropping the worker until it re-registers`);
      m.dispatchFailures.inc({ worker: worker.id, reason: 'unreachable' });
      return redispatch(job, worker);
    }
    if (job.final) return release(job); // cancelled while dispatching; the cancel already reached the worker or will be ignored
    if (res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      log(`worker ${worker.id} answered ${res.status} for ${job.id}; trying elsewhere`);
      worker.cooldownUntil = Date.now() + dispatchCooldownMs;
      m.dispatchFailures.inc({ worker: worker.id, reason: 'server_error' });
      return redispatch(job, worker, false);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      m.dispatchFailures.inc({ worker: worker.id, reason: 'rejected' });
      job.push({ state: 'failed', error: { code: 'DISPATCH_REJECTED', message: `worker ${worker.id} rejected the job: ${body?.error?.message ?? `HTTP ${res.status}`}` } });
      return release(job);
    }
    await res.body?.cancel().catch(() => {}); // the events stream tells us the rest
    follow(job, worker);
  }

  /** Puts a job back in the queue after its worker could not take it. */
  function redispatch(job, worker, dropWorker = true) {
    release(job, false);
    if (dropWorker) removeWorker(worker, null);
    if (job.final) return;
    job.push({ state: 'queued', workerId: null, variant: null });
    enqueue(job);
    schedulePump(REDISPATCH_DELAY_MS);
  }

  function follow(job, worker) {
    const ac = new AbortController();
    job.follow = ac;
    followJobEvents({
      url: `${worker.url}/v1/jobs/${encodeURIComponent(job.id)}/events`,
      headers: () => workerHeaders(worker),
      signal: ac.signal,
      maxRetries: 3,
      onEvent: e => {
        if (e.state === 'queued' && !e.progress) return;
        job.push({
          state: e.state === 'queued' ? job.state : e.state,
          workerId: worker.id,
          ...(e.progress ? { progress: e.progress } : {}),
          ...(e.stderrTail && !['succeeded', 'failed', 'cancelled'].includes(e.state) ? { stderrTail: e.stderrTail } : {}),
          ...(['succeeded', 'failed', 'cancelled'].includes(e.state)
            ? { exitCode: e.exitCode ?? null, error: e.error, outputs: e.outputs ?? [], stderrTail: e.stderrTail ?? null }
            : {}),
        });
      },
    })
      .catch(err => {
        if (ac.signal.aborted || job.final) return;
        job.push({ state: 'failed', error: { code: 'WORKER_LOST', message: `lost the event stream from worker ${worker.id}: ${err.message}` } });
      })
      .finally(() => release(job));
  }

  function release(job, pumpAfter = true) {
    if (job.released || !job.worker) return;
    job.released = true;
    const w = job.worker;
    w.used[job.pool] = Math.max(0, (w.used[job.pool] ?? 1) - 1);
    w.jobs.delete(job.id);
    job.follow?.abort();
    if (pumpAfter) schedulePump();
  }

  /** Removes a worker. With `reason`, its unfinished jobs fail with that error. */
  function removeWorker(worker, reason) {
    if (workers.get(worker.id) !== worker) return;
    workers.delete(worker.id);
    for (const id of [...worker.jobs]) {
      const job = jobs.get(id);
      if (!job) continue;
      if (reason && !job.final) job.push({ state: 'failed', error: reason });
      if (reason) release(job, false);
    }
    log(`worker ${worker.id} removed${reason ? `: ${reason.message}` : ''}`);
  }

  /** Where a tunnel worker is called: the tunnel port on the sshd host's bind address. */
  const advertiseUrl = port => `http://${tunnelConfig.bind}:${port}`;

  /** What a worker needs to open its tunnel: the sshd host, user, the port to listen on there, and the host keys to pin. */
  const tunnelParams = e => ({
    host: tunnelConfig.host,
    sshPort: tunnelConfig.sshPort,
    user: tunnelConfig.user,
    remoteBind: tunnelConfig.bind,
    remotePort: e.port,
    hostKeys: tunnelConfig.hostKeys,
    keyExpiresAt: new Date(e.keyExpiresAt).toISOString(),
  });

  function register(body, bearer = null) {
    if (!body || typeof body.id !== 'string' || !body.id || typeof body.url !== 'string') {
      throw new FleetError('INVALID_WORKER', 'register needs id and url', { status: 400 });
    }
    // The orchestrator calls this address and Prometheus scrapes it, so it has to be a plain http(s) URL.
    try {
      if (!['http:', 'https:'].includes(new URL(body.url).protocol)) throw new Error('not http(s)');
    } catch {
      throw new FleetError('INVALID_WORKER', 'url must be an http or https URL the orchestrator can reach', { status: 400 });
    }
    let slots;
    try {
      slots = normalizeSlots(body.slots ?? { default: 1 });
    } catch (err) {
      throw new FleetError('INVALID_WORKER', err.message, { status: 400 });
    }
    let kinds;
    try {
      kinds = normalizeKinds(body.kinds);
    } catch (err) {
      throw new FleetError('INVALID_WORKER', err.message, { status: 400 });
    }
    const now = Date.now();
    let worker = workers.get(body.id);
    if (!worker) {
      worker = { id: body.id, url: '', slots, used: {}, kinds, token: null, capabilities: new Set(), version: null, lastSeen: now, draining: false, cooldownUntil: 0, jobs: new Set() };
      workers.set(body.id, worker);
      log(`worker ${body.id} joined at ${body.url} with slots ${JSON.stringify(slots)}`);
    }
    worker.url = body.url.replace(/\/+$/, '');
    worker.slots = slots;
    worker.kinds = kinds;
    worker.token = bearer;
    worker.capabilities = new Set(Array.isArray(body.capabilities) ? body.capabilities : []);
    worker.version = body.version ?? null;
    worker.lastSeen = now;

    // A job we sent that the worker no longer lists was lost (for example the worker restarted).
    if (Array.isArray(body.active)) {
      const active = new Set(body.active);
      for (const id of [...worker.jobs]) {
        const job = jobs.get(id);
        if (!job || job.final || active.has(id) || now - (job.assignedAt ?? now) < lostJobGraceMs) continue;
        job.push({ state: 'failed', error: { code: 'WORKER_LOST', message: `worker ${worker.id} no longer has the job` } });
        release(job, false);
      }
    }
    if (adopting.size && Array.isArray(body.active)) {
      for (const id of body.active) {
        const entry = adopting.get(id);
        if (!entry || entry.job.workerId !== worker.id) continue;
        adopting.delete(id);
        adopt(entry.job, worker);
      }
    }
    schedulePump();
    return { ok: true, heartbeatTimeoutMs };
  }

  function sweep() {
    const now = Date.now();
    for (const [id, entry] of adopting) {
      if (now < entry.deadline) continue;
      adopting.delete(id);
      const { job } = entry;
      job.push(job.cancelWanted
        ? { state: 'cancelled', error: { code: 'CANCELLED', message: 'cancelled (the orchestrator restarted and the worker did not report the job)' } }
        : { state: 'failed', error: { code: 'ORCHESTRATOR_RESTARTED', message: `the orchestrator restarted and worker ${job.workerId ?? '?'} did not report the job within ${adoptGraceMs} ms` } });
    }
    for (const worker of [...workers.values()]) {
      if (now - worker.lastSeen > heartbeatTimeoutMs) {
        m.workersLost.inc();
        removeWorker(worker, { code: 'WORKER_LOST', message: `worker ${worker.id} missed its heartbeats` });
      }
    }
    pump();
  }

  const backend = {
    submit(input) {
      const spec = parseSpec(input);
      spec.id ??= `job_${randomUUID()}`;
      const existing = jobs.get(spec.id);
      if (existing) {
        if (canonicalJson(existing.spec) !== canonicalJson(spec)) {
          throw new FleetError('ID_CONFLICT', `job ${spec.id} already exists with a different spec`, { status: 409 });
        }
        return { created: false, job: existing.snapshot() };
      }
      if (queue.length >= maxQueued) throw new FleetError('QUEUE_FULL', 'queue is full', { status: 503 });
      pruneFinished(jobs, keepFinished);
      jobStore?.prune(keepFinished);
      const job = /** @type {Job} */ (new JobRecord(spec));
      jobs.set(spec.id, job);
      jobStats.track(job);
      track(job);
      if (peerNet && !spec.workerPreference && !localCanPlaceNow(spec)) return placeOnPeerOrQueue(job);
      enqueue(job);
      pump();
      return { created: true, queued: queue.includes(job), job: job.snapshot() };
    },
    get: id => jobs.get(id)?.snapshot() ?? null,
    list: () => [...jobs.values()].map(j => j.snapshot()),
    subscribe(id, after, fn) {
      const job = jobs.get(id);
      if (!job) throw new FleetError('NOT_FOUND', `job ${id} not found`, { status: 404 });
      return job.subscribe(after, fn);
    },
    async cancel(id) {
      const job = jobs.get(id);
      if (!job) return null;
      if (job.final) return job.snapshot();
      if (job.placing) {
        // Still asking a peer: the placement sees cancelWanted and does not queue or follow the job.
        job.cancelWanted = true;
        job.push({ state: 'cancelled', error: { code: 'CANCELLED', message: 'cancelled before it started' } });
        return job.snapshot();
      }
      if (job.peer) {
        job.cancelWanted = true;
        await cancelOnPeer(job);
        return job.snapshot();
      }
      const idx = queue.indexOf(job);
      if (idx >= 0) {
        queue.splice(idx, 1);
        job.push({ state: 'cancelled', error: { code: 'CANCELLED', message: 'cancelled before it started' } });
        return job.snapshot();
      }
      if (adopting.has(id) && !job.worker) {
        // Restored as running but its worker has not reported yet: cancel it when it does.
        job.cancelWanted = true;
        return job.snapshot();
      }
      const worker = job.worker;
      try {
        const res = await fetch(`${worker.url}/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE', headers: workerHeaders(worker), signal: AbortSignal.timeout(5000) });
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
        if (res.status === 404) throw new Error('worker does not know the job');
      } catch (err) {
        // The worker cannot be told; record the cancel here so the slot is not held forever.
        job.push({ state: 'cancelled', error: { code: 'CANCELLED', message: `cancelled (worker ${worker.id} unreachable: ${err.message})` } });
        release(job);
      }
      return job.snapshot();
    },
    async writeStdin(id, data) {
      const job = jobs.get(id);
      if (!job) throw new FleetError('NOT_FOUND', `job ${id} not found`, { status: 404 });
      if (job.final || !job.worker || job.state === 'queued') throw new FleetError('NOT_RUNNING', 'job is not running', { status: 409 });
      const res = await fetch(`${job.worker.url}/v1/jobs/${encodeURIComponent(id)}/stdin`, {
        method: 'POST',
        headers: workerHeaders(job.worker, { 'content-type': 'application/octet-stream' }),
        body: data,
        signal: AbortSignal.timeout(5000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new FleetError(body?.error?.code ?? 'STDIN_FAILED', body?.error?.message ?? `HTTP ${res.status}`, { status: res.status });
      return { bytes: body?.bytes ?? data.length };
    },
    async closeStdin(id) {
      const job = jobs.get(id);
      if (!job) throw new FleetError('NOT_FOUND', `job ${id} not found`, { status: 404 });
      if (job.final || !job.worker || job.state === 'queued') throw new FleetError('NOT_RUNNING', 'job is not running', { status: 409 });
      const res = await fetch(`${job.worker.url}/v1/jobs/${encodeURIComponent(id)}/stdin/close`, { method: 'POST', headers: workerHeaders(job.worker), signal: AbortSignal.timeout(5000) });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new FleetError(body?.error?.code ?? 'STDIN_FAILED', body?.error?.message ?? `HTTP ${res.status}`, { status: res.status });
      return { closed: true };
    },
    /** Streams a running job's stdout from its worker; waits while the job is still queued. */
    async openStdout(id) {
      const job = jobs.get(id);
      if (!job) throw new FleetError('NOT_FOUND', `job ${id} not found`, { status: 404 });
      if (!job.spec.stdout) throw new FleetError('NO_STDOUT', 'job was not started with stdout: true', { status: 409 });
      const deadline = Date.now() + 60_000;
      while (!job.worker || job.state === 'queued') {
        if (job.final) throw new FleetError('NOT_RUNNING', 'job ended before it started', { status: 409 });
        if (Date.now() > deadline) throw new FleetError('NOT_RUNNING', 'job did not start in time', { status: 409 });
        await new Promise(r => setTimeout(r, 100));
      }
      return getStream(`${job.worker.url}/v1/jobs/${encodeURIComponent(id)}/stdout`, { headers: workerHeaders(job.worker) });
    },
    capabilities() {
      const pools = {};
      const caps = new Set();
      for (const w of workers.values()) {
        for (const [pool, total] of Object.entries(w.slots)) {
          pools[pool] ??= { total: 0, used: 0 };
          pools[pool].total += total;
          pools[pool].used += w.used[pool] ?? 0;
        }
        for (const c of w.capabilities) caps.add(c);
      }
      return { role: 'orchestrator', version: VERSION, workers: workers.size, slots: pools, queued: queue.length, capabilities: [...caps].sort() };
    },
  };

  /**
   * Who may read the sshd helpers' data (authorized keys, revoked ports): the `tunnel` scope, which is the static
   * sshd token or a client or issuer token that has it. In open mode only the static sshd token gets in, and with no
   * sshd token configured the helpers answer 403 rather than being open.
   */
  function helperAllowed(req, res, who) {
    if (!authOpen) return allowed(res, who, 'tunnel');
    if (!sshdToken) {
      send(res, 403, { error: { code: 'FORBIDDEN', message: 'the tunnel helper endpoints need FFFLEET_TUNNEL_TOKEN (open mode serves no helper data without it)' } });
      return false;
    }
    if (checkBearer(req, sshdToken)) return true;
    send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or wrong tunnel token' } }, { 'www-authenticate': 'Bearer realm="fffleet"' });
    return false;
  }

  async function extraRoutes(req, res, reqUrl, who) {
    const path = reqUrl.pathname;
    if (ui && (await serveUi(req, res, path))) return true;
    if (peerNet && path === '/v1/peer/jobs' && req.method === 'POST') {
      // Another orchestrator relays a job here. Taken only when it fits now: a peer never queues a relayed job.
      if (!allowed(res, who, 'jobs')) return true;
      const via = String(req.headers[VIA_HEADER] ?? '').split(',').map(s => s.trim()).filter(Boolean);
      if (via.includes(peerNet.selfId)) {
        send(res, 409, { error: { code: 'PEER_LOOP', message: 'this job already passed through this orchestrator' } });
        return true;
      }
      const input = await readJson(req);
      const spec = parseSpec(input);
      if (!localCanPlaceNow(spec)) {
        send(res, 409, { error: { code: 'PEER_FULL', message: 'no free slot here for this job' } });
        return true;
      }
      const { created, job } = backend.submit(input);
      send(res, created ? 201 : 200, job);
      return true;
    }
    if (path === '/v1/auth/methods' && req.method === 'GET') {
      send(res, 200, { password: true, oidc: oidcLogin !== null }, { 'cache-control': 'no-store' });
      return true;
    }
    if (oidcLogin && path === '/v1/auth/oidc/login' && req.method === 'GET') {
      const location = await oidcLogin.start().catch(err => {
        log(`OIDC login could not start: ${err.message}`);
        return null;
      });
      redirectTo(res, location ?? `${oidcLogin.ui}#oidc_error=login_unavailable`);
      return true;
    }
    if (oidcLogin && path === '/v1/auth/oidc/callback' && req.method === 'GET') {
      const out = await oidcLogin.finish(reqUrl.searchParams).catch(err => {
        log(`OIDC callback failed: ${err.message}`);
        return { ok: false, location: `${oidcLogin.ui}#oidc_error=provider_unreachable` };
      });
      m.tokensIssued.inc({ client: out.ok ? 'oidc' : 'oidc-failed' });
      redirectTo(res, out.location);
      return true;
    }
    if (path === '/v1/auth/token' && req.method === 'POST') {
      const raw = (await readBody(req, 64 * 1024)).toString('utf8');
      const json = (req.headers['content-type'] ?? '').includes('application/json');
      let body;
      try {
        body = json ? JSON.parse(raw || '{}') : new URLSearchParams(raw);
      } catch {
        body = {};
      }
      const out = await issueToken({ req, body, clients: clientStore, signer });
      if (out.status === 200) m.tokensIssued.inc({ client: out.body.access_token && JSON.parse(Buffer.from(out.body.access_token.split('.')[1], 'base64url')).sub });
      else m.loginFailures.inc({ error: out.body.error });
      send(res, out.status, out.body, out.headers);
      return true;
    }
    if (path === '/v1/auth/keys' && req.method === 'GET') {
      // Public keys are public: workers fetch them to check tokens without holding a secret.
      send(res, 200, signer.jwks(), { 'cache-control': 'max-age=300' });
      return true;
    }
    if (path === '/v1/workers/register' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        const given = bearerOf(req);
        // A worker enrolled for a tunnel registers with its own secret only (a revoked one gets 401), and its URL is
        // the one the orchestrator gave it, never the one in the body.
        const enrolled = Boolean(body && typeof body.id === 'string' && tunnels?.get(body.id));
        const tunnelWorker = enrolled && Boolean(given) && tunnels.authenticate(body.id, given);
        // The shared worker token (open when none is set and no issuer is configured), or the join secret of a
        // worker this orchestrator started itself, or a token with the `worker` scope for this worker id.
        let ok = tunnelWorker || (!enrolled && ((workerToken ? checkBearer(req, workerToken) : !oidc) || (given && body && autoscaler?.acceptsJoin(body.id, given))));
        let bearer = given;
        if (!ok && !enrolled && given && body && typeof body.id === 'string') {
          const who = await authenticate(req);
          // Admin tokens (the static token, `admin` clients) never register workers, as before: workers get the `worker` scope.
          if (who && who.scopes.has('worker') && !who.admin && workerIdAllowed(who, body.id)) {
            ok = true;
            // A token that expires is not kept: the worker is called with the dispatch token.
            bearer = null;
          }
        }
        if (!ok) {
          send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or wrong worker token' } });
          return true;
        }
        if (tunnelWorker) body.url = advertiseUrl(tunnels.get(body.id).port);
        send(res, 200, register(body, bearer));
      } catch (err) {
        sendError(res, err);
      }
      return true;
    }
    // Tunnels (see tunnels.js). `tunnels` is open by the time the HTTP server listens, see start().
    if (path === '/v1/workers/enroll' && req.method === 'POST') {
      try {
        if (!tunnelConfig.enrollToken && !autoscaler?.hasTunnelPools()) throw new FleetError('TUNNELS_DISABLED', 'worker enrolment is off: set FFFLEET_ENROLL_TOKEN or give a pool "tunnel: true"', { status: 403 });
        const body = await readJson(req);
        // Either the shared enrol token, or the join secret of an instance a tunnel pool started (it has no enrol token).
        const viaEnrol = Boolean(tunnelConfig.enrollToken) && checkBearer(req, tunnelConfig.enrollToken);
        const viaJoin = !viaEnrol && Boolean(autoscaler?.acceptsTunnelJoin(body?.id, bearerOf(req)));
        if (!viaEnrol && !viaJoin) {
          send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or wrong enrol token' } }, { 'www-authenticate': 'Bearer realm="fffleet"' });
          return true;
        }
        // The shared enrol token never takes over an id that is a live non-tunnel worker or an instance the autoscaler
        // runs; the join secret of such an instance is the only way to enrol it (and it is only for tunnel pools).
        if (viaEnrol && typeof body?.id === 'string' && (workers.has(body.id) || autoscaler?.owns(body.id))) {
          throw new FleetError('WORKER_ID_IN_USE', `worker ${body.id} is registered or run by the autoscaler; it cannot enrol for a tunnel`, { status: 409 });
        }
        const e = tunnels.enroll({ id: body?.id, publicKey: body?.publicKey });
        log(`worker ${body.id} enrolled for tunnel port ${e.port}${viaJoin ? ' (autoscaled, join secret)' : ''}`);
        send(res, 200, { id: body.id, workerSecret: e.workerSecret, advertiseUrl: advertiseUrl(e.port), tunnel: tunnelParams(e) });
      } catch (err) {
        sendError(res, err);
      }
      return true;
    }
    const rotate = path.match(/^\/v1\/workers\/([^/]+)\/rotate-key$/);
    if (rotate && req.method === 'POST') {
      try {
        const id = decodeURIComponent(rotate[1]);
        const body = await readJson(req);
        const r = tunnels.rotate(id, bearerOf(req), body?.publicKey);
        log(`worker ${id} rotated its tunnel key`);
        send(res, 200, {
          id,
          advertiseUrl: advertiseUrl(r.port),
          tunnel: { ...tunnelParams({ port: r.port, keyExpiresAt: r.keyExpiresAt }), graceUntil: r.graceUntil > 0 ? new Date(r.graceUntil).toISOString() : null },
        });
      } catch (err) {
        sendError(res, err);
      }
      return true;
    }
    if (path === '/v1/tunnel/authorized-keys' && req.method === 'GET') {
      // For the sshd helper (fffleet-tunnel-keys): one authorized_keys line per valid key of this fingerprint.
      // Anything it does not recognise gets an empty answer, which sshd reads as "no key".
      if (helperAllowed(req, res, who)) {
        const fp = reqUrl.searchParams.get('fp') ?? '';
        const entries = /^SHA256:[A-Za-z0-9+/]{43}$/.test(fp) ? tunnels.validKeysFor(fp) : [];
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(authorizedKeysText(entries, tunnelConfig.bind));
      }
      return true;
    }
    if (path === '/v1/tunnel/revoked' && req.method === 'GET') {
      // For the reaper on the sshd host (fffleet-tunnel-reaper): plain text, one port per line; live sessions on them end.
      if (helperAllowed(req, res, who)) {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(tunnels.revoked().map(r => `${r.port}\n`).join(''));
      }
      return true;
    }
    if (path === '/v1/tunnels' && req.method === 'GET') {
      if (allowed(res, who, 'admin')) send(res, 200, { tunnels: tunnels.list().map(t => ({ ...t, connected: workers.has(t.id) })) });
      return true;
    }
    const forgetTunnel = path.match(/^\/v1\/tunnels\/([^/]+)\/forget$/);
    if (forgetTunnel && req.method === 'POST') {
      if (allowed(res, who, 'admin')) {
        const id = decodeURIComponent(forgetTunnel[1]);
        const r = tunnels.forget(id);
        if (!r) {
          send(res, 404, { error: { code: 'NOT_FOUND', message: 'no tunnel enrolment with that id' } });
        } else {
          log(`tunnel enrolment of worker ${id} forgotten (port ${r.port} released)`);
          send(res, 200, { id, port: r.port, forgotten: true });
        }
      }
      return true;
    }
    const revokeTunnel = path.match(/^\/v1\/tunnels\/([^/]+)\/revoke$/);
    if (revokeTunnel && req.method === 'POST') {
      if (allowed(res, who, 'admin')) {
        const id = decodeURIComponent(revokeTunnel[1]);
        const r = tunnels.revoke(id);
        if (!r) {
          send(res, 404, { error: { code: 'NOT_FOUND', message: 'no tunnel enrolment with that id' } });
        } else {
          const worker = workers.get(id);
          if (worker) removeWorker(worker, { code: 'WORKER_REVOKED', message: `worker ${id} was revoked` });
          log(`tunnel of worker ${id} revoked (port ${r.port})`);
          send(res, 200, { id, port: r.port, revokedAt: new Date(r.revokedAt).toISOString(), connected: false });
        }
      }
      return true;
    }
    // A tunnel worker's metrics are fetched through the orchestrator (its tunnel port is only on the sshd host).
    const workerMetrics = path.match(/^\/v1\/workers\/([^/]+)\/metrics$/);
    if (workerMetrics && req.method === 'GET') {
      if (allowed(res, who, 'metrics')) {
        const id = decodeURIComponent(workerMetrics[1]);
        const worker = workers.get(id);
        if (!worker || !tunnels?.get(id)) {
          send(res, 404, { error: { code: 'NOT_FOUND', message: 'no tunnel worker with that id is registered' } });
        } else {
          try {
            const r = await fetch(`${worker.url}/metrics`, { headers: workerHeaders(worker), signal: AbortSignal.timeout(5000) });
            if (!r.ok) {
              await r.body?.cancel().catch(() => {});
              send(res, 502, { error: { code: 'WORKER_METRICS_FAILED', message: `worker ${id} answered HTTP ${r.status}` } });
            } else {
              res.writeHead(200, { 'content-type': r.headers.get('content-type') ?? 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
              res.end(Buffer.from(await r.arrayBuffer()));
            }
          } catch (err) {
            send(res, 502, { error: { code: 'WORKER_METRICS_FAILED', message: `worker ${id} did not answer: ${err.message}` } });
          }
        }
      }
      return true;
    }
    if (path === '/v1/sd/prometheus' && req.method === 'GET') {
      // Prometheus HTTP service discovery: one target per worker, scraped at its /metrics.
      // Tunnel workers are the exception: the target is this orchestrator, at /v1/workers/<id>/metrics (see above),
      // on the host and scheme Prometheus used to reach this endpoint.
      if (allowed(res, who, 'metrics')) {
        const self = {
          host: req.headers.host ?? new URL(url).host,
          scheme: req.headers['x-forwarded-proto'] ?? (req.socket.encrypted ? 'https' : 'http'),
        };
        send(res, 200, [...workers.values()].map(w => {
          if (tunnels?.get(w.id)) {
            return { targets: [self.host], labels: { __scheme__: self.scheme, __metrics_path__: `/v1/workers/${encodeURIComponent(w.id)}/metrics`, fffleet_worker: w.id } };
          }
          const u = new URL(w.url);
          return { targets: [u.host], labels: { __scheme__: u.protocol.slice(0, -1), __metrics_path__: `${u.pathname.replace(/\/+$/, '')}/metrics`, fffleet_worker: w.id } };
        }));
      }
      return true;
    }
    if (path === '/v1/pools' && req.method === 'GET') {
      if (allowed(res, who, 'admin')) send(res, 200, autoscaler ? autoscaler.describe() : { pools: [] });
      return true;
    }
    const drain = path.match(/^\/v1\/workers\/([^/]+)\/drain$/);
    if ((path === '/v1/workers' && req.method === 'GET') || (drain && req.method === 'POST')) {
      if (!allowed(res, who, 'admin')) return true;
      if (drain) {
        const worker = workers.get(decodeURIComponent(drain[1]));
        if (!worker) send(res, 404, { error: { code: 'NOT_FOUND', message: 'worker not found' } });
        else {
          worker.draining = true;
          send(res, 200, describe(worker));
        }
        return true;
      }
      send(res, 200, { workers: [...workers.values()].map(describe) });
      return true;
    }
    return false;
  }

  function describe(w) {
    return { id: w.id, url: w.url, slots: w.slots, kinds: w.kinds, used: w.used, draining: w.draining, version: w.version, lastSeen: new Date(w.lastSeen).toISOString(), jobs: [...w.jobs], capabilityCount: w.capabilities.size };
  }

  return {
    backend,
    workers,
    registry,
    signer,
    get autoscaler() {
      return autoscaler;
    },
    get url() {
      return url;
    },
    async start() {
      if (!jobStore && stateFile) jobStore = await openSqliteJobStore(stateFile);
      if (jobStore) restore();
      if ((tunnelConfig.enrollToken || scaling?.pools.some(p => p.tunnel)) && !tunnelConfig.host) throw new Error('worker enrolment needs the sshd host workers connect to (tunnel.host, FFFLEET_TUNNEL_HOST)');
      tunnels = await openTunnelRegistry({ stateFile, ports: tunnelConfig.ports, keyTtlMs: tunnelConfig.keyTtlMs });
      if (oidc && scaling && !joinKey && !scaling.autoscale.joinSecret && scaling.pools.some(p => p.provider !== 'process')) {
        throw new Error('with oidc enabled, autoscale.joinSecret (or joinKey) is required so autoscaled workers\' join secrets do not derive from the signing key');
      }
      ({ server, url } = await listen(createApiHandler({ backend, authenticate, metrics: () => registry.render(), extraRoutes }), { port, host }));
      if (!token && !clientStore) log('no FFFLEET_TOKEN and no clients file: the job API is open to anyone who can reach it');
      if ((token || clientStore) && !oidc && !workerToken && !scaling) log('no FFFLEET_WORKER_TOKEN: anyone who can reach this orchestrator can register a worker and receive jobs (docs/security.md)');
      if (oidc && !oidc.dispatch && !workerToken) log('oidc without dispatch credentials and without FFFLEET_WORKER_TOKEN: workers that register with an issuer token are called without credentials (see docs/security.md)');
      await refreshDispatchToken();
      discovery?.start();
      dispatchTimer = setInterval(refreshDispatchToken, 30000);
      dispatchTimer.unref?.();
      sweeper = setInterval(sweep, sweepMs);
      sweeper.unref?.();
      log(`fffleet-orchestrator listening on ${url}`);
      if (scaling) {
        const view = {
          queue: () => queue.map(j => ({ id: j.id, spec: j.spec, waitedMs: Date.now() - Date.parse(j.createdAt) })),
          workers: () => workers.values(),
          drain: id => {
            const w = workers.get(id);
            if (w) w.draining = true;
          },
          forget: id => {
            const w = workers.get(id);
            if (w) removeWorker(w, { code: 'WORKER_REMOVED', message: `worker ${id} was removed by the autoscaler` });
          },
          publicUrl: () => scaling.publicUrl ?? url,
          // A removed autoscaled worker's tunnel key stops working at once; its port is freed later (tunnels.js).
          revokeTunnel: id => {
            const r = tunnels?.revoke(id);
            if (r) log(`tunnel of autoscaled worker ${id} revoked (port ${r.port})`);
          },
        };
        const providers = createProviders(scaling, { onExit: id => autoscaler?.exited(id), log, overrides: providerOverrides });
        autoscaler = createAutoscaler({
          config: scaling,
          providers,
          view,
          joinKey: joinKey ?? scaling.autoscale.joinSecret ?? signingKeyBytes() ?? undefined,
          log: msg => log(msg),
          metrics: scaleMetrics,
        });
        await autoscaler.start();
      }
      return this;
    },
    async stop() {
      await autoscaler?.stop();
      tunnels?.close();
      clearInterval(sweeper);
      clearInterval(dispatchTimer);
      discovery?.stop();
      clearTimeout(pumpTimer);
      for (const job of jobs.values()) job.follow?.abort();
      if (server) await close(server);
      jobStore?.close();
    },
  };
}
