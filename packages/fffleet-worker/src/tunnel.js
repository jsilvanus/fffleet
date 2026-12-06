// Worker side of a worker tunnel (see fffleet-orchestrator's tunnels.js and deploy/tunnel/).
//
// A worker behind NAT enrols once with the shared enrol token (FFFLEET_ENROLL_TOKEN), keeps its per-worker secret and
// its ed25519 key in the state directory, and holds an `ssh -R` reverse tunnel open to the sshd host. The orchestrator
// then calls the worker through that tunnel with the same secret. The key is rotated at half its TTL; the secret
// is the only credential needed for that, so a worker whose key already expired recovers without the shared token.
//
// The ssh command line is an argv array (never a shell string), and every value from the orchestrator is validated
// before it is used. No runtime dependencies: system OpenSSH (`ssh`, `ssh-keygen`) is run as child processes.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const KEY_NAME = 'id_ed25519';
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const HOST_PATTERN = /^(?!-)[A-Za-z0-9.:-]{1,253}$/;
const USER_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
const BIND_PATTERN = /^(?!-)[A-Za-z0-9.:-]{1,253}$/;
const KEY_LINE = /^ssh-ed25519 [A-Za-z0-9+/=]{1,200}$/;
const HOST_KEY_LINE = /^ssh-[a-z0-9@.-]+ [A-Za-z0-9+/=]+$/;
const ROTATE_RETRY_MS = 60_000;
/** The longest delay setTimeout honours: a longer one fires at once (Node warns and uses 1 ms). */
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_BACKOFF = { baseMs: 1000, maxMs: 60_000, stableMs: 30_000 };

const fail = message => {
  throw new Error(`tunnel: ${message}`);
};

const IPV4_PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./];

/**
 * Whether a URL host is loopback or a private (RFC 1918, link-local, unique-local) IP address. A host name other than
 * localhost counts as not private: it is not looked up here.
 * @param {string} hostname  As URL.hostname gives it (IPv6 in brackets).
 */
export function isPrivateHost(hostname) {
  const h = String(hostname).replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.includes(':')) return h === '::1' || /^f[cd]/.test(h) || h.startsWith('fe80:');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false;
  return IPV4_PRIVATE.some(re => re.test(h));
}

/**
 * A warning when the orchestrator URL is plain http to a host that is not loopback or private: the enrolment token and
 * the pinned ssh host keys would travel unencrypted. Null when there is nothing to say.
 * @param {string} orchestratorUrl
 * @returns {string | null}
 */
export function plaintextWarning(orchestratorUrl) {
  let u;
  try {
    u = new URL(orchestratorUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || isPrivateHost(u.hostname)) return null;
  return `orchestrator URL ${u.origin} is plain http to a host that is not loopback or private: the enrolment token and the pinned ssh host keys travel unencrypted; use https`;
}

const port = (value, what) => {
  if (!Number.isInteger(value) || value < 1 || value > 65535) fail(`bad ${what}`);
  return value;
};

/**
 * Validates the tunnel parameters the orchestrator sends (enrolment and rotation). Returns them normalised, with
 * keyExpiresAt as milliseconds.
 * @param {unknown} raw
 */
export function parseTunnelParams(raw) {
  if (!raw || typeof raw !== 'object') fail('no tunnel parameters in the reply');
  const t = /** @type {Record<string, unknown>} */ (raw);
  if (typeof t.host !== 'string' || !HOST_PATTERN.test(t.host)) fail('bad sshd host');
  if (typeof t.user !== 'string' || !USER_PATTERN.test(t.user)) fail('bad ssh user');
  if (typeof t.remoteBind !== 'string' || !BIND_PATTERN.test(t.remoteBind)) fail('bad remote bind address');
  if (!Array.isArray(t.hostKeys) || t.hostKeys.length === 0 || t.hostKeys.some(k => typeof k !== 'string' || !HOST_KEY_LINE.test(k))) {
    fail('bad host keys');
  }
  const keyExpiresAt = typeof t.keyExpiresAt === 'number' ? t.keyExpiresAt : Date.parse(/** @type {string} */ (t.keyExpiresAt));
  if (!Number.isFinite(keyExpiresAt)) fail('bad key expiry');
  return {
    host: t.host,
    sshPort: port(t.sshPort, 'sshd port'),
    user: t.user,
    remoteBind: t.remoteBind,
    remotePort: port(t.remotePort, 'remote port'),
    hostKeys: /** @type {string[]} */ (t.hostKeys),
    keyExpiresAt,
  };
}

/**
 * The ssh argv that opens the reverse tunnel. Exported for tests and for operators who want to run it by hand.
 * @param {{ keyPath: string, knownHostsPath: string, host: string, sshPort: number, user: string, remoteBind: string, remotePort: number, localPort: number }} o
 */
export function sshArgs(o) {
  const bind = o.remoteBind.includes(':') ? `[${o.remoteBind}]` : o.remoteBind;
  return [
    '-N', '-T',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${o.knownHostsPath}`,
    '-i', o.keyPath,
    '-R', `${bind}:${o.remotePort}:127.0.0.1:${o.localPort}`,
    '-p', String(o.sshPort),
    `${o.user}@${o.host}`,
  ];
}

/** Reads `ssh-ed25519 <base64>` from an OpenSSH .pub file, dropping the comment. */
export function readPublicKey(file) {
  const [type, body] = readFileSync(file, 'utf8').trim().split(/\s+/);
  const line = `${type} ${body}`;
  if (!KEY_LINE.test(line)) fail('ssh-keygen did not produce an ed25519 public key');
  return line;
}

/** Default key generator: system ssh-keygen, no passphrase. Replaces any file already at keyPath. */
export function sshKeygen(bin, keyPath) {
  for (const p of [keyPath, `${keyPath}.pub`]) rmSync(p, { force: true });
  const r = spawnSync(bin, ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.error) throw r.error;
  if (r.status !== 0) fail(`${bin} exited with ${r.status}`);
  chmodSync(keyPath, 0o600);
  return readPublicKey(`${keyPath}.pub`);
}

function writeSecret(file, text) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Supervises one worker tunnel.
 *
 * @param {object} opts
 * @param {string} opts.id                       Worker id (also the enrolment id).
 * @param {string} opts.orchestratorUrl
 * @param {string} [opts.enrollToken]            Needed only when there is no saved enrolment.
 * @param {string} opts.stateDir                 Holds tunnel.json (secret, 0600), the key pair and known_hosts.
 * @param {() => number} opts.localPort          The worker's own listening port (the tunnel points at it).
 * @param {string} [opts.sshBin='ssh']
 * @param {string} [opts.keygenBin='ssh-keygen']
 * @param {(keyPath: string) => string} [opts.generateKey]  Writes a key pair at keyPath (+ .pub), returns the public line.
 * @param {typeof fetch} [opts.fetch]
 * @param {typeof spawn} [opts.spawn]
 * @param {{ baseMs: number, maxMs: number, stableMs: number }} [opts.backoff]
 * @param {() => number} [opts.now]
 * @param {(msg: string) => void} [opts.log]
 */
export function createTunnelClient({
  id,
  orchestratorUrl,
  enrollToken = null,
  stateDir,
  localPort,
  sshBin = 'ssh',
  keygenBin = 'ssh-keygen',
  generateKey = keyPath => sshKeygen(keygenBin, keyPath),
  fetch: fetchFn = fetch,
  spawn: spawnFn = spawn,
  backoff = DEFAULT_BACKOFF,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('worker id must be 1-64 characters of letters, digits, _ . -');
  if (!orchestratorUrl) fail('needs the orchestrator URL');
  if (!stateDir) fail('needs a state directory (FFFLEET_STATE_DIR)');
  const base = orchestratorUrl.replace(/\/+$/, '');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const paths = {
    state: path.join(stateDir, 'tunnel.json'),
    key: path.join(stateDir, KEY_NAME),
    knownHosts: path.join(stateDir, 'known_hosts'),
  };

  /** @type {null | { id: string, workerSecret: string, advertiseUrl: string, issuedAt: number, publicKey: string, tunnel: ReturnType<typeof parseTunnelParams> }} */
  let state = null;
  let child = null;
  let stopped = true;
  let replacing = false;
  let restartTimer = null;
  let rotateTimer = null;
  let rotating = null;
  let backoffMs = backoff.baseMs;
  let plaintextWarned = false;

  function loadState() {
    if (!existsSync(paths.state)) return null;
    const s = JSON.parse(readFileSync(paths.state, 'utf8'));
    if (s.id !== id || typeof s.workerSecret !== 'string' || typeof s.publicKey !== 'string' || !Number.isFinite(s.issuedAt)) {
      fail(`${paths.state} belongs to another worker; remove the state directory to start over`);
    }
    return { ...s, tunnel: parseTunnelParams(s.tunnel) };
  }

  function saveState() {
    writeSecret(paths.state, `${JSON.stringify(state, null, 2)}\n`);
  }

  function writeKnownHosts(t) {
    const where = t.sshPort === 22 ? t.host : `[${t.host}]:${t.sshPort}`;
    writeSecret(paths.knownHosts, t.hostKeys.map(k => `${where} ${k}\n`).join(''));
  }

  async function call(pathname, bearer, body) {
    const res = await fetchFn(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) fail(`${pathname} returned HTTP ${res.status}`);
    return data;
  }

  async function enrol() {
    if (!enrollToken) fail('no saved enrolment and no FFFLEET_ENROLL_TOKEN to enrol with');
    const publicKey = generateKey(paths.key);
    const body = await call('/v1/workers/enroll', enrollToken, { id, publicKey });
    if (!body || body.id !== id || typeof body.workerSecret !== 'string' || body.workerSecret.length < 16) fail('bad enrolment reply');
    const next = {
      id,
      workerSecret: body.workerSecret,
      advertiseUrl: String(body.advertiseUrl ?? ''),
      issuedAt: now(),
      publicKey,
      tunnel: parseTunnelParams(body.tunnel),
    };
    state = next;
    writeKnownHosts(state.tunnel);
    saveState();
    log(`enrolled as ${id}; tunnel port ${state.tunnel.remotePort} on ${state.tunnel.host}`);
  }

  /** Rotates the key with the per-worker secret. Concurrent calls share one rotation. */
  function rotateKey() {
    if (rotating) return rotating;
    rotating = (async () => {
      const next = path.join(stateDir, `${KEY_NAME}.next`);
      try {
        const publicKey = generateKey(next);
        const body = await call(`/v1/workers/${encodeURIComponent(id)}/rotate-key`, state.workerSecret, { publicKey });
        const tunnel = parseTunnelParams(body?.tunnel);
        renameSync(next, paths.key);
        renameSync(`${next}.pub`, `${paths.key}.pub`);
        state = { ...state, publicKey, issuedAt: now(), advertiseUrl: String(body.advertiseUrl ?? state.advertiseUrl), tunnel };
        writeKnownHosts(tunnel);
        saveState();
        log('rotated the tunnel key');
        scheduleRotation();
      } finally {
        rmSync(next, { force: true });
        rmSync(`${next}.pub`, { force: true });
        rotating = null;
      }
    })();
    return rotating;
  }

  function scheduleRotation() {
    clearTimeout(rotateTimer);
    if (stopped) return;
    const at = state.issuedAt + (state.tunnel.keyExpiresAt - state.issuedAt) / 2;
    const wait = Math.max(0, at - now());
    // A long key lifetime can be past what a timer holds. The timer then only reschedules, and rotation waits for the real time.
    rotateTimer = setTimeout(() => (wait > MAX_TIMER_MS ? scheduleRotation() : runRotation()), Math.min(wait, MAX_TIMER_MS));
    rotateTimer.unref?.();
  }

  async function runRotation() {
    try {
      await rotateKey();
      restartWithNewKey();
    } catch (err) {
      log(`key rotation failed, retrying in ${ROTATE_RETRY_MS} ms: ${err.message}`);
      rotateTimer = setTimeout(runRotation, ROTATE_RETRY_MS);
      rotateTimer.unref?.();
    }
  }

  /** The ssh child runs with the key it was started with, so a new key means a new child. */
  function restartWithNewKey() {
    if (stopped) return;
    clearTimeout(restartTimer);
    restartTimer = null;
    if (child) {
      replacing = true;
      child.kill('SIGTERM');
    } else {
      spawnSsh();
    }
  }

  function spawnSsh() {
    if (stopped) return;
    const t = state.tunnel;
    const args = sshArgs({
      keyPath: paths.key,
      knownHostsPath: paths.knownHosts,
      host: t.host,
      sshPort: t.sshPort,
      user: t.user,
      remoteBind: t.remoteBind,
      remotePort: t.remotePort,
      localPort: localPort(),
    });
    const startedAt = now();
    const c = spawnFn(sshBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    child = c;
    let stderr = '';
    c.stderr?.on('data', d => {
      stderr = (stderr + d).slice(-500);
    });
    c.on('error', err => log(`ssh could not start: ${err.message}`));
    c.on('close', (code, signal) => {
      if (child === c) child = null;
      if (stopped) return;
      if (replacing) {
        replacing = false;
        spawnSsh();
        return;
      }
      if (now() - startedAt >= backoff.stableMs) backoffMs = backoff.baseMs;
      const why = stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : '';
      log(`ssh tunnel ended (${code ?? signal})${why}`);
      scheduleRestart();
    });
  }

  function scheduleRestart() {
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, backoff.maxMs);
    log(`retrying the tunnel in ${delay} ms`);
    restartTimer = setTimeout(restart, delay);
    restartTimer.unref?.();
  }

  async function restart() {
    restartTimer = null;
    if (stopped) return;
    try {
      if (now() >= state.tunnel.keyExpiresAt) await rotateKey();
    } catch (err) {
      log(`key rotation failed: ${err.message}`);
      scheduleRestart();
      return;
    }
    spawnSsh();
  }

  return {
    /** Loads the saved enrolment, or enrols with the enrol token. Call before the worker starts listening. */
    async ensureEnrolled() {
      if (!plaintextWarned) {
        plaintextWarned = true;
        const warning = plaintextWarning(base);
        if (warning) log(warning);
      }
      state = loadState();
      if (!state) {
        await enrol();
      } else if (!existsSync(paths.key)) {
        // Secret kept, key file lost: a new key goes in with the secret, no enrol token needed.
        await rotateKey();
      }
      return this;
    },

    /** The per-worker secret: the worker accepts it, and the orchestrator calls the worker with it. */
    get secret() {
      if (!state) fail('not enrolled yet');
      return state.workerSecret;
    },

    get advertiseUrl() {
      return state?.advertiseUrl ?? null;
    },

    /** Starts the ssh supervisor (after the worker listens, since the tunnel points at its port). */
    async start() {
      if (!stopped) return this;
      if (!state) fail('start() before ensureEnrolled()');
      stopped = false;
      if (now() >= state.tunnel.keyExpiresAt) {
        await rotateKey().catch(err => log(`key rotation failed: ${err.message}`));
      }
      scheduleRotation();
      spawnSsh();
      return this;
    },

    /** Ends the ssh child (SIGTERM, SIGKILL after 5 s) and stops rotating. */
    async stop() {
      stopped = true;
      clearTimeout(restartTimer);
      clearTimeout(rotateTimer);
      restartTimer = null;
      rotateTimer = null;
      const c = child;
      child = null;
      if (c && c.exitCode === null && c.signalCode === null) {
        await new Promise(resolve => {
          const killer = setTimeout(() => c.kill('SIGKILL'), 5000);
          killer.unref?.();
          c.once('close', () => {
            clearTimeout(killer);
            resolve();
          });
          c.kill('SIGTERM');
        });
      }
    },
  };
}
