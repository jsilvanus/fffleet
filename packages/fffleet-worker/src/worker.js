import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { createTunnelClient } from './tunnel.js';
import { JobManager, detectCapabilities, parseProbes, probeCapabilities } from 'fffleet';
import {
  Registry, close, createApiHandler, createAuthenticator, createExternalIssuer, createRemoteKeySet, createTokenVerifier,
  hostMetrics, jobMetrics, listen, procStats, processMetrics,
} from 'fffleet/server';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * A worker daemon: runs jobs on this machine and serves the fffleet job API.
 * With `orchestratorUrl` it registers itself and sends a heartbeat listing its active jobs.
 *
 * @param {object} [opts]
 * @param {string} [opts.id]
 * @param {number} [opts.port]
 * @param {string} [opts.host]
 * @param {string | null} [opts.token]              Static token that is granted full access (the orchestrator sends it).
 * @param {string | null} [opts.keysUrl]            An orchestrator's /v1/auth/keys: tokens it issued are accepted too, with their scopes.
 * @param {Record<string, number> | string} [opts.slots]   Pools, or 'auto' / 'auto:<cores per job>' to size them from the CPU count.
 * @param {{ dir: string, maxBytes?: number | string } | null} [opts.cache]   Keeps staged s3:/http inputs between jobs.
 * @param {('batch' | 'stream')[] | string} [opts.kinds]   Job kinds this worker takes; both by default. A batch-only and a stream-only worker keep long streams from starving encodes.
 * @param {string} [opts.ffmpegPath]
 * @param {string} [opts.workRoot]
 * @param {string[]} [opts.extraCapabilities]       Added to the detected ones, e.g. 'mount:/data/media'.
 * @param {string | string[]} [opts.probe]           Hosts to test with a TCP connect, `[alias=]host:port`. While one connects the worker advertises net:<host>:<port> (and net:<alias>).
 * @param {number} [opts.probeIntervalMs]
 * @param {string | string[] | null} [opts.orchestratorUrl]  One orchestrator, or an ordered list (primary first). See failoverAfterBeats.
 * @param {number} [opts.failoverAfterBeats]        Consecutive failed heartbeats to the active orchestrator before the next one in the list is used.
 * @param {number} [opts.returnAfterMs]             While on a fallback, how long the primary must answer before the worker switches back to it (hysteresis).
 * @param {string | null} [opts.orchestratorToken]  Worker token the orchestrator expects.
 * @param {string | null} [opts.advertiseUrl]       URL the orchestrator should call; defaults to the listen URL.
 * @param {number} [opts.heartbeatMs]
 * @param {number} [opts.progressIntervalMs]
 * @param {Record<string, Function | object>} [opts.executors]  Extra job types: type -> (spec, runtime) => Promise<result>, or an isolated descriptor { isolate: true, module, memoryMb?, timeoutMs? }.
 * @param {object | null} [opts.s3]                   S3 settings (see s3ConfigFromEnv); adds the scheme:s3 capability.
 * @param {object | null} [opts.oidc]               Tokens from an external OIDC issuer: { issuer, jwksUrl, audience, scopes?, fetch? }. `audience` is this worker's resource identifier; the orchestrator's dispatch token must carry the `dispatch` scope for it.
 * @param {string | { get(): Promise<string> } | null} [opts.orchestratorToken]  Worker token, or a token provider (createTokenProvider) that is asked for a fresh token on every registration and heartbeat.
 * @param {object | null} [opts.tunnel]             Worker tunnel (tunnel.js): { enrollToken, stateDir, sshBin?, keygenBin?, generateKey?, fetch?, spawn?, backoff?, now? }.
 *   Needs orchestratorUrl. The worker enrols on start, then accepts its own per-worker secret as its token (the orchestrator calls it with that).
 * @param {(msg: string) => void} [opts.log]
 */
export function createWorker({
  id = `worker-${hostname()}`,
  port = 5100,
  host = '0.0.0.0',
  token = null,
  keysUrl = null,
  oidc = null,
  slots = { default: 2 },
  kinds = undefined,
  ffmpegPath = 'ffmpeg',
  workRoot,
  extraCapabilities = [],
  probe = [],
  probeIntervalMs = 30000,
  orchestratorUrl = null,
  orchestratorToken = null,
  advertiseUrl = null,
  failoverAfterBeats = 3,
  returnAfterMs = 60000,
  heartbeatMs = 5000,
  progressIntervalMs = 1000,
  executors = {},
  s3 = null,
  cache = null,
  tunnel = null,
  log = () => {},
} = {}) {
  const manager = new JobManager({ slots, kinds, ffmpegPath, workRoot, workerId: id, capabilities: () => capabilities, progressIntervalMs, executors, s3, cache });
  const probes = parseProbes(probe);
  let baseCapabilities = [];
  let probed = [];
  let capabilities = [];
  let probeTimer = null;
  const rebuild = () => { capabilities = [...new Set([...baseCapabilities, ...probed])].sort(); };
  async function refreshProbes() {
    const next = await probeCapabilities(probes);
    const changed = next.join() !== probed.join();
    probed = next;
    rebuild();
    if (changed) log(`reachable: ${next.join(', ') || 'none of the probed hosts'}`);
  }
  let server = null;
  let url = null;
  let heartbeat = null;
  let registered = false;
  let active = 0;
  let misses = 0;
  let primaryHealthySince = null;
  let lastRegisteredWith = null;
  let unauthorizedHinted = false;

  // The orchestrators in order of preference. The worker registers with one at a time: the active one.
  const urls = (Array.isArray(orchestratorUrl) ? orchestratorUrl : orchestratorUrl ? [orchestratorUrl] : []).map(u => String(u).replace(/\/+$/, ''));
  if (!(failoverAfterBeats >= 1)) throw new Error('failoverAfterBeats must be 1 or more');
  if (!(returnAfterMs >= 0)) throw new Error('returnAfterMs must be 0 or more');
  if (tunnel && !urls.length) throw new Error('a worker tunnel needs orchestratorUrl');
  // A tunnel enrols with the first orchestrator only; see the README on failover and tunnels.
  const tunnelClient = tunnel
    ? createTunnelClient({ id, orchestratorUrl: urls[0], ...tunnel, localPort: () => Number(new URL(url).port), log })
    : null;
  // The static token is the worker's own tunnel secret once enrolled (see start).
  let staticToken = token;
  const verifier = keysUrl ? createTokenVerifier({ getKey: createRemoteKeySet(keysUrl) }) : null;
  const external = oidc ? createExternalIssuer({ issuer: oidc.issuer, jwksUrl: oidc.jwksUrl, audience: oidc.audience, scopes: oidc.scopes, fetch: oidc.fetch }) : null;
  const makeAuthenticate = () => createAuthenticator({ token: staticToken, verify: verifier, external, open: !staticToken && !keysUrl && !oidc });
  let authenticateNow = makeAuthenticate();
  const authenticate = req => authenticateNow(req);

  const registry = new Registry();
  processMetrics(registry);
  hostMetrics(registry, manager.workRoot);
  const jobStats = jobMetrics(registry, () => manager.jobs.values());
  manager.on('job', record => jobStats.track(record));
  const slotsTotal = registry.gauge('fffleet_slots', 'Slots per pool.', ['pool']);
  const slotsUsed = registry.gauge('fffleet_slots_used', 'Slots in use per pool.', ['pool']);
  const queued = registry.gauge('fffleet_queue_length', 'Jobs waiting for a slot on this worker.');
  const speed = registry.gauge('fffleet_job_speed', 'Encoding speed of a running job as a multiple of real time.', ['job', 'owner', 'class']);
  const fps = registry.gauge('fffleet_job_fps', 'Frames per second of a running job.', ['job', 'owner', 'class']);
  const procCpu = registry.gauge('fffleet_ffmpeg_cpu_seconds', 'CPU time used so far by a running ffmpeg process (Linux).', ['job']);
  const procRss = registry.gauge('fffleet_ffmpeg_resident_memory_bytes', 'Resident memory of a running ffmpeg process (Linux).', ['job']);
  const transferred = registry.counter('fffleet_transfer_bytes_total', 'Bytes staged in and uploaded out of this worker.', ['direction', 'scheme']);
  const info = registry.gauge('fffleet_build_info', 'Version of this fffleet process.', ['role', 'version', 'worker']);
  info.set({ role: 'worker', version: VERSION, worker: id }, 1);
  manager.on('transfer', t => transferred.inc({ direction: t.direction, scheme: t.scheme }, t.bytes));
  registry.collect(async () => {
    for (const g of [slotsTotal, slotsUsed, speed, fps, procCpu, procRss]) g.reset();
    const stats = manager.stats();
    for (const [pool, p] of Object.entries(stats.pools)) {
      slotsTotal.set({ pool }, p.total);
      slotsUsed.set({ pool }, p.used);
    }
    queued.set({}, stats.queued);
    for (const r of manager.jobs.values()) {
      if (r.state !== 'running') continue;
      const l = { job: r.id, owner: r.spec.owner, class: r.spec.class };
      if (r.progress?.speed != null) speed.set(l, r.progress.speed);
      if (r.progress?.fps != null) fps.set(l, r.progress.fps);
      const ps = r.run?.pid ? await procStats(r.run.pid) : null;
      if (ps) {
        procCpu.set({ job: r.id }, ps.cpuSeconds);
        procRss.set({ job: r.id }, ps.rssBytes);
      }
    }
  });

  const backend = {
    submit: spec => manager.submit(spec),
    get: jobId => manager.get(jobId),
    list: () => manager.list(),
    cancel: jobId => manager.cancel(jobId),
    writeStdin: (jobId, data) => manager.writeStdin(jobId, data),
    closeStdin: jobId => manager.closeStdin(jobId),
    openStdout: jobId => manager.openStdout(jobId),
    subscribe: (jobId, after, fn) => manager.subscribe(jobId, after, fn),
    capabilities: () => ({ id, version: VERSION, kinds: manager.kinds, slots: manager.stats().pools, queued: manager.stats().queued, capabilities }),
  };

  async function register(base = urls[active]) {
    const bearer = tunnelClient
      ? tunnelClient.secret
      : typeof orchestratorToken === 'object' && orchestratorToken ? await orchestratorToken.get() : orchestratorToken;
    const res = await fetch(`${base}/v1/workers/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ id, url: advertiseUrl ?? url, slots: manager.slots, kinds: manager.kinds, capabilities, version: VERSION, active: manager.activeIds() }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      // The enrolment is gone (revoked, forgotten, or never there): only the operator can fix that, so say how.
      if (res.status === 401 && tunnelClient && !unauthorizedHinted) {
        unauthorizedHinted = true;
        log(`register got 401: the tunnel enrolment of ${id} is revoked or unknown on the orchestrator. Ask the operator to revoke and forget it there, then remove FFFLEET_STATE_DIR/tunnel.json and start this worker again to enrol.`);
      }
      throw new Error(`register returned HTTP ${res.status}`);
    }
    unauthorizedHinted = false;
    if (base !== lastRegisteredWith) log(`registered with ${base} as ${id}`);
    registered = true;
    lastRegisteredWith = base;
  }

  /** Does the orchestrator answer at all? Its public keys endpoint needs no token and has no side effect. */
  async function reachable(base) {
    try {
      const res = await fetch(`${base}/v1/auth/keys`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** One heartbeat to the active orchestrator, then the failover and return-to-primary rules. */
  async function beat() {
    try {
      await register();
      misses = 0;
    } catch (err) {
      if (registered) log(`heartbeat to ${urls[active]} failed: ${err.message}`);
      registered = false;
      misses++;
      if (urls.length > 1 && misses >= failoverAfterBeats) {
        const from = urls[active];
        active = (active + 1) % urls.length;
        misses = 0;
        primaryHealthySince = null;
        log(`no answer from ${from} for ${failoverAfterBeats} heartbeats: failing over to ${urls[active]}`);
        await register().catch(e => log(`registration with ${urls[active]} failed: ${e.message}`));
        return;
      }
    }
    // On a fallback: watch the primary, and go back to it once it has answered for returnAfterMs.
    if (urls.length > 1 && active !== 0) {
      if (await reachable(urls[0])) {
        primaryHealthySince ??= Date.now();
        if (Date.now() - primaryHealthySince >= returnAfterMs) {
          log(`${urls[0]} has answered for ${returnAfterMs} ms: returning to it from ${urls[active]}`);
          active = 0;
          misses = 0;
          primaryHealthySince = null;
          await register().catch(e => log(`registration with ${urls[0]} failed: ${e.message}`));
        }
      } else {
        primaryHealthySince = null;
      }
    }
  }

  return {
    id,
    manager,
    registry,
    get url() {
      return url;
    },
    get capabilities() {
      return capabilities;
    },

    async start() {
      // type:ffmpeg, type:ffprobe and type:flash-analysis come from detection, so a machine without ffmpeg does not claim them.
      const builtIn = new Set(['ffmpeg', 'ffprobe', 'flash-analysis']);
      const types = Object.keys(manager.executors).filter(t => !builtIn.has(t)).map(t => `type:${t}`);
      const schemes = manager.s3 ? ['scheme:s3'] : [];
      baseCapabilities = [...new Set([...(await detectCapabilities(ffmpegPath)), ...types, ...schemes, ...extraCapabilities])];
      if (tunnelClient) {
        await tunnelClient.ensureEnrolled();
        staticToken = tunnelClient.secret;
        authenticateNow = makeAuthenticate();
      }
      await refreshProbes();
      if (probes.length) {
        // The heartbeat carries the capabilities, so a host that becomes (un)reachable is picked up by the orchestrator within a beat.
        probeTimer = setInterval(() => void refreshProbes().catch(() => {}), probeIntervalMs);
        probeTimer.unref?.();
      }
      ({ server, url } = await listen(createApiHandler({ backend, authenticate, metrics: () => registry.render() }), { port, host }));
      if (tunnelClient) await tunnelClient.start();
      if (!staticToken && !keysUrl && !oidc && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
        log('no FFFLEET_TOKEN or FFFLEET_WORKER_TOKEN: anyone who can reach this port can run ffmpeg as this user (docs/security.md)');
      }
      log(`fffleet-worker ${id} listening on ${url} with slots ${JSON.stringify(manager.slots)} for ${manager.kinds.join(' and ')} jobs`);
      if (urls.length) {
        // The first orchestrator in the list that answers takes this worker; the rest are fallbacks.
        let first = false;
        for (let i = 0; i < urls.length && !first; i++) {
          active = i;
          try {
            await register(urls[i]);
            first = true;
          } catch (err) {
            log(`first registration failed with ${urls[i]}, trying the next: ${err.message}`);
          }
        }
        if (!first) active = 0;
        heartbeat = setInterval(() => void beat(), heartbeatMs);
        heartbeat.unref?.();
      }
      return this;
    },

    /** Stops taking jobs, cancels running ones and closes the server. */
    async stop() {
      clearInterval(heartbeat);
      clearInterval(probeTimer);
      await tunnelClient?.stop();
      await manager.close();
      if (server) await close(server);
    },
  };
}
