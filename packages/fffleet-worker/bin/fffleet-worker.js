#!/usr/bin/env node
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTokenProvider, s3ConfigFromEnv } from 'fffleet';
import { createWorker } from '../src/worker.js';

const env = process.env;
const list = v => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : []);
const orchestratorUrls = list(env.FFFLEET_ORCHESTRATOR_URL).map(u => u.replace(/\/+$/, ''));

// Extra job types: FFFLEET_EXECUTORS lists modules (package names or paths) that default-export
// { type, run(spec, runtime) } or an array of them. Workers with them claim type:<type>.
// An entry with `isolate: true` runs each job in a child process (see fffleet's isolate.js); its module is
// then imported by URL in that child, so it is recorded as a file URL.
const executors = {};
for (const ref of list(env.FFFLEET_EXECUTORS)) {
  const isPath = ref.startsWith('.') || isAbsolute(ref);
  const specifier = isPath ? pathToFileURL(resolve(ref)).href : ref;
  const moduleUrl = isPath ? specifier : import.meta.resolve(ref);
  const mod = await import(specifier);
  for (const e of [mod.default].flat()) {
    if (!e || typeof e.type !== 'string' || typeof e.run !== 'function') throw new Error(`${ref}: default export must be { type, run } or an array of them`);
    executors[e.type] = e.isolate === true
      ? { isolate: true, module: moduleUrl, memoryMb: e.memoryMb, timeoutMs: e.timeoutMs, run: e.run }
      : e.run;
  }
}

// Tokens from an external OIDC issuer. Incoming: the orchestrator's dispatch token (FFFLEET_OIDC_AUDIENCE is this worker's resource identifier).
const oidc = env.FFFLEET_OIDC_ISSUER && env.FFFLEET_OIDC_JWKS_URL && env.FFFLEET_OIDC_AUDIENCE
  ? { issuer: env.FFFLEET_OIDC_ISSUER, jwksUrl: env.FFFLEET_OIDC_JWKS_URL, audience: env.FFFLEET_OIDC_AUDIENCE, scopes: env.FFFLEET_OIDC_SCOPES || null }
  : null;
if (env.FFFLEET_OIDC_ISSUER && !oidc) throw new Error('FFFLEET_OIDC_ISSUER needs FFFLEET_OIDC_JWKS_URL and FFFLEET_OIDC_AUDIENCE');
// Outgoing: registering with the orchestrator with this worker's own issuer client (scope fleet:work).
const registerLogin = env.FFFLEET_WORKER_CLIENT_ID && env.FFFLEET_WORKER_CLIENT_SECRET && env.FFFLEET_OIDC_TOKEN_URL
  ? createTokenProvider({
      tokenUrl: env.FFFLEET_OIDC_TOKEN_URL,
      resource: env.FFFLEET_OIDC_REGISTER_RESOURCE || undefined,
      clientId: env.FFFLEET_WORKER_CLIENT_ID,
      clientSecret: env.FFFLEET_WORKER_CLIENT_SECRET,
      scope: env.FFFLEET_OIDC_REGISTER_SCOPE || 'fleet:work',
    })
  : null;

function tunnelFromEnv(env) {
  if (!env.FFFLEET_TUNNEL || env.FFFLEET_TUNNEL === 'off') return null;
  if (env.FFFLEET_TUNNEL !== 'auto') throw new Error('FFFLEET_TUNNEL must be auto or off');
  if (!env.FFFLEET_ORCHESTRATOR_URL) throw new Error('FFFLEET_TUNNEL=auto needs FFFLEET_ORCHESTRATOR_URL');
  if (!env.FFFLEET_STATE_DIR) throw new Error('FFFLEET_TUNNEL=auto needs FFFLEET_STATE_DIR (keys and the worker secret are kept there)');
  return {
    // FFFLEET_ENROLL_JOIN: the join secret an autoscaled instance is started with (it enrols only while its instance lives).
    enrollToken: env.FFFLEET_ENROLL_TOKEN || env.FFFLEET_ENROLL_JOIN || null,
    stateDir: env.FFFLEET_STATE_DIR,
    sshBin: env.FFFLEET_SSH_BIN || undefined,
    keygenBin: env.FFFLEET_SSH_KEYGEN_BIN || undefined,
  };
}

const worker = createWorker({
  oidc,
  executors,
  id: env.FFFLEET_WORKER_ID || undefined,
  port: Number(env.PORT ?? 5100),
  host: env.HOST ?? '0.0.0.0',
  // Behind an orchestrator the worker usually accepts the same token it registers with.
  token: env.FFFLEET_TOKEN || env.FFFLEET_WORKER_TOKEN || null,
  slots: env.FFFLEET_SLOTS || 'default=2',
  kinds: env.FFFLEET_KINDS || undefined,
  ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
  // An orchestrator's /v1/auth/keys: apps and Prometheus can then use the tokens it issued on this worker too.
  // Only when a static token is set; a worker with no token stays open, as before.
  keysUrl: env.FFFLEET_KEYS_URL || ((env.FFFLEET_TOKEN || env.FFFLEET_WORKER_TOKEN) && orchestratorUrls.length ? `${orchestratorUrls[0]}/v1/auth/keys` : null),
  workRoot: env.FFFLEET_WORK_DIR || undefined,
  extraCapabilities: list(env.FFFLEET_CAPABILITIES),
  probe: list(env.FFFLEET_PROBE),
  probeIntervalMs: Number(env.FFFLEET_PROBE_INTERVAL_MS ?? 30000),
  // FFFLEET_ORCHESTRATOR_URL may list several, primary first; the worker fails over to the next after missed heartbeats.
  orchestratorUrl: orchestratorUrls.length ? orchestratorUrls : null,
  failoverAfterBeats: Number(env.FFFLEET_FAILOVER_AFTER ?? 3),
  returnAfterMs: Number(env.FFFLEET_RETURN_AFTER_MS ?? 60000),
  // Worker tunnel for a worker behind NAT: enrols with FFFLEET_ENROLL_TOKEN (or FFFLEET_ENROLL_JOIN), keeps its key and secret in FFFLEET_STATE_DIR.
  tunnel: tunnelFromEnv(env),
  orchestratorToken: registerLogin ?? (env.FFFLEET_WORKER_TOKEN || null),
  advertiseUrl: env.FFFLEET_ADVERTISE_URL || null,
  heartbeatMs: Number(env.FFFLEET_HEARTBEAT_MS ?? 5000),
  s3: s3ConfigFromEnv(env),
  cache: env.FFFLEET_CACHE_DIR ? { dir: env.FFFLEET_CACHE_DIR, maxBytes: env.FFFLEET_CACHE_MAX_SIZE || undefined } : null,
  log: msg => console.log(`[fffleet-worker] ${msg}`),
});

await worker.start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    console.log(`[fffleet-worker] ${sig}: stopping`);
    await worker.stop();
    process.exit(0);
  });
}
