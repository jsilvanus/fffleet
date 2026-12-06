// Tunnel enrolments: which worker holds which SSH public key and which port on the sshd host.
//
// A worker that cannot be reached directly (behind NAT) enrols once with the shared enrol token, then keeps an
// `ssh -R` reverse tunnel open to the sshd host. This module keeps the enrolments: a per-worker secret (only its
// SHA-256 is stored), the worker's current and grace public keys with their expiry, and a port per worker id.
// No runtime dependencies: SQLite through node:sqlite when a state file is given, in memory otherwise.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { FleetError } from 'fffleet';

export const KEY_TYPE = 'ssh-ed25519';
export const DEFAULT_PORT_RANGE = '7100-7199';
export const DEFAULT_KEY_TTL_MS = 7 * 24 * 3600 * 1000;
/** After a rotation the previous key keeps working this long, so a restart mid-rotation does not lose the tunnel. */
export const ROTATION_GRACE_MS = 5 * 60 * 1000;
/**
 * A revoked enrolment keeps its port this long, so the reaper (which polls /v1/tunnel/revoked) has ended any live
 * session before the port can be handed to another worker. After that the row stays as a tombstone (its id stays
 * blocked until `forget`), but the port is free for a new worker. Autoscaled workers get a new id each time, so
 * without the release they would use up the range one instance at a time.
 */
export const REVOKED_PORT_HOLD_MS = 10 * 60 * 1000;

const MAX_KEY_LENGTH = 256;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SCHEMA_VERSION = 1;

const invalid = (message) => new FleetError('INVALID_TUNNEL_KEY', message, { status: 400 });

/**
 * Checks an OpenSSH public key line: exactly `ssh-ed25519 <base64>`, no options, no comment, one line.
 * Returns the normalised line and its SHA256 fingerprint (the form `ssh-keygen -lf` prints).
 * @param {unknown} line
 */
export function validatePublicKey(line) {
  if (typeof line !== 'string' || line.length > MAX_KEY_LENGTH || /[\r\n\0]/.test(line)) {
    throw invalid(`public key must be one line of at most ${MAX_KEY_LENGTH} characters`);
  }
  const parts = line.trim().split(' ');
  if (parts.length !== 2 || parts[0] !== KEY_TYPE) throw invalid(`public key must be a single ${KEY_TYPE} key without options or comment`);
  let blob;
  try {
    blob = Buffer.from(parts[1], 'base64');
  } catch {
    throw invalid('public key is not base64');
  }
  // An ed25519 key blob: string "ssh-ed25519" (4 + 11 bytes), then string key of 32 bytes (4 + 32 bytes).
  const ok = blob.length === 51
    && blob.readUInt32BE(0) === KEY_TYPE.length
    && blob.subarray(4, 4 + KEY_TYPE.length).toString('latin1') === KEY_TYPE
    && blob.readUInt32BE(4 + KEY_TYPE.length) === 32
    && blob.toString('base64') === parts[1];
  if (!ok) throw invalid(`public key is not a valid ${KEY_TYPE} key`);
  return { line: `${KEY_TYPE} ${parts[1]}`, fingerprint: fingerprintOf(blob) };
}

/** `SHA256:<base64 without padding>` of a key blob, as OpenSSH prints it. */
export function fingerprintOf(blob) {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Parses "7100-7199" (or "7100") into { low, high }. Ports below 1024 are refused. */
export function parsePortRange(spec = DEFAULT_PORT_RANGE) {
  const m = String(spec).trim().match(/^(\d{4,5})(?:\s*-\s*(\d{4,5}))?$/);
  if (!m) throw new Error(`tunnel port range "${spec}" must look like 7100-7199`);
  const low = Number(m[1]);
  const high = m[2] === undefined ? low : Number(m[2]);
  if (low < 1024 || high > 65535 || low > high) throw new Error(`tunnel port range "${spec}" must be between 1024 and 65535, low first`);
  return { low, high };
}

const hashSecret = secret => createHash('sha256').update(String(secret)).digest();
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const generateWorkerSecret = () => randomBytes(32).toString('base64url');

/**
 * Opens the enrolment store.
 * @param {object} [opts]
 * @param {string | null} [opts.stateFile]  SQLite file (the same file as the job store is fine). Without it: memory only.
 * @param {string} [opts.ports]             Port range for tunnels, e.g. "7100-7199".
 * @param {number} [opts.keyTtlMs]          How long a worker's key stays valid without rotation.
 * @param {() => number} [opts.now]
 */
export async function openTunnelRegistry({ stateFile = null, ports = DEFAULT_PORT_RANGE, keyTtlMs = DEFAULT_KEY_TTL_MS, now = () => Date.now() } = {}) {
  const range = parsePortRange(ports);
  /** @type {Map<string, Row>} */
  const rows = new Map();
  let db = null;
  if (stateFile) {
    let DatabaseSync;
    try {
      ({ DatabaseSync } = await import('node:sqlite'));
    } catch (err) {
      throw new Error(`tunnel enrolments in a state file need node:sqlite (Node 22.13 or later): ${err.message}`);
    }
    db = new DatabaseSync(stateFile);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > SCHEMA_VERSION) throw new Error(`${stateFile} was written by a newer fffleet (schema ${version})`);
    db.exec(`CREATE TABLE IF NOT EXISTS tunnel_enrolments (
      id TEXT PRIMARY KEY,
      secret_hash BLOB NOT NULL,
      public_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      port INTEGER NOT NULL,
      key_expires_at INTEGER NOT NULL,
      grace_key TEXT,
      grace_fingerprint TEXT,
      grace_until INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    )`);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    for (const r of db.prepare('SELECT * FROM tunnel_enrolments').all()) rows.set(r.id, fromDb(r));
  }

  const save = row => {
    rows.set(row.id, row);
    if (!db) return;
    db.prepare(`INSERT OR REPLACE INTO tunnel_enrolments
      (id, secret_hash, public_key, fingerprint, port, key_expires_at, grace_key, grace_fingerprint, grace_until, revoked_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.secretHash, row.publicKey, row.fingerprint, row.port, row.keyExpiresAt,
      row.graceKey, row.graceFingerprint, row.graceUntil, row.revokedAt, row.createdAt,
    );
  };

  /** Whether a revoked row still holds its port: the reaper has had REVOKED_PORT_HOLD_MS to end its session. */
  const inHold = (r, t = now()) => r.revokedAt !== null && r.revokedAt > t - REVOKED_PORT_HOLD_MS;

  /** Lowest port in the range that no enrolment holds. Revoked enrolments keep theirs for the hold only. */
  function allocatePort() {
    const held = new Set([...rows.values()].filter(r => r.revokedAt === null || inHold(r)).map(r => r.port));
    for (let p = range.low; p <= range.high; p++) if (!held.has(p)) return p;
    throw new FleetError('TUNNEL_PORTS_EXHAUSTED', `no free tunnel port in ${range.low}-${range.high}`, { status: 507 });
  }

  /** The enrolment (any state) that already uses this public key fingerprint, if any. */
  const rowWithFingerprint = fp => [...rows.values()].find(r => r.fingerprint === fp || r.graceFingerprint === fp) ?? null;

  /** The row for id, if its secret matches and it is not revoked. */
  function authenticated(id, secret) {
    const row = rows.get(id);
    if (!row || row.revokedAt !== null || typeof secret !== 'string') return null;
    return sameHash(hashSecret(secret), row.secretHash) ? row : null;
  }

  const registry = {
    /** Whether `id` is an enrolled, unrevoked worker with this secret. Used by register and heartbeat. */
    authenticate(id, secret) {
      return authenticated(id, secret) !== null;
    },

    /**
     * Enrols a new worker id. An id that already has a row, revoked or not, is refused: a revocation is permanent
     * until the row is forgotten (`forget`). Returns the worker secret, shown to the worker once; only its hash is kept.
     */
    enroll({ id, publicKey }) {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new FleetError('INVALID_WORKER', 'worker id may use letters, digits, ".", "_" and "-" (64 characters at most)', { status: 400 });
      const key = validatePublicKey(publicKey);
      if (rows.has(id)) {
        throw new FleetError('WORKER_ENROLLED', `worker ${id} is already enrolled or was revoked; to enrol it again, revoke it and run "fffleet-orchestrator tunnels forget ${id}"`, { status: 409 });
      }
      const other = rowWithFingerprint(key.fingerprint);
      if (other) throw new FleetError('KEY_IN_USE', `that public key is already enrolled for worker ${other.id}; one key cannot serve two workers`, { status: 409 });
      const workerSecret = generateWorkerSecret();
      const t = now();
      const row = {
        id,
        secretHash: hashSecret(workerSecret),
        publicKey: key.line,
        fingerprint: key.fingerprint,
        port: allocatePort(),
        keyExpiresAt: t + keyTtlMs,
        graceKey: null,
        graceFingerprint: null,
        graceUntil: 0,
        revokedAt: null,
        createdAt: t,
      };
      save(row);
      return { workerSecret, port: row.port, keyExpiresAt: row.keyExpiresAt };
    },

    /**
     * Replaces the worker's key. Authenticated by the worker secret, so it works after the key has expired.
     * The old key stays valid for ROTATION_GRACE_MS. A key another enrolment already uses is refused.
     */
    rotate(id, secret, publicKey) {
      const row = authenticated(id, secret);
      if (!row) throw new FleetError('UNAUTHORIZED', 'unknown worker, wrong secret, or revoked', { status: 401 });
      const key = validatePublicKey(publicKey);
      const other = rowWithFingerprint(key.fingerprint);
      if (other && other.id !== id) throw new FleetError('KEY_IN_USE', `that public key is already enrolled for worker ${other.id}; one key cannot serve two workers`, { status: 409 });
      const t = now();
      if (key.fingerprint !== row.fingerprint) {
        row.graceKey = row.publicKey;
        row.graceFingerprint = row.fingerprint;
        row.graceUntil = t + ROTATION_GRACE_MS;
      }
      row.publicKey = key.line;
      row.fingerprint = key.fingerprint;
      row.keyExpiresAt = t + keyTtlMs;
      save(row);
      return { port: row.port, keyExpiresAt: row.keyExpiresAt, graceUntil: row.graceUntil };
    },

    /**
     * Revokes an enrolment: no key, no registration, and the id stays blocked (a tombstone) until it is forgotten.
     * Its port is held for REVOKED_PORT_HOLD_MS, then released. Null for an unknown id.
     */
    revoke(id) {
      const row = rows.get(id);
      if (!row) return null;
      if (row.revokedAt === null) {
        row.revokedAt = now();
        save(row);
      }
      return { id, port: row.port, revokedAt: row.revokedAt };
    },

    /**
     * The enrolments whose current or grace key matches `fingerprint` and is still valid, with the port and key
     * line. Revoked and expired keys are never returned.
     * @returns {{ id: string, port: number, publicKey: string }[]}
     */
    validKeysFor(fingerprint) {
      const t = now();
      const out = [];
      for (const row of rows.values()) {
        if (row.revokedAt !== null) continue;
        if (row.fingerprint === fingerprint && row.keyExpiresAt > t) {
          out.push({ id: row.id, port: row.port, publicKey: row.publicKey });
        } else if (row.graceFingerprint === fingerprint && row.graceUntil > t) {
          out.push({ id: row.id, port: row.port, publicKey: row.graceKey });
        }
      }
      return out;
    },

    /**
     * Deletes a revoked enrolment, so its id may enrol again. Refused (409) for an enrolment that is not revoked, and
     * for one revoked less than REVOKED_PORT_HOLD_MS ago: until the hold ends the reaper still has to end its live
     * session, and only the row lets the reaper see that port. Null for an unknown id.
     */
    forget(id) {
      const row = rows.get(id);
      if (!row) return null;
      if (row.revokedAt === null) throw new FleetError('WORKER_NOT_REVOKED', `worker ${id} is not revoked; revoke it before forgetting it`, { status: 409 });
      const t = now();
      if (inHold(row, t)) {
        const wait = Math.ceil((row.revokedAt + REVOKED_PORT_HOLD_MS - t) / 1000);
        throw new FleetError('REVOKE_HOLD', `worker ${id} was revoked too recently; its port is released in ${wait} s, forget it after that`, { status: 409 });
      }
      rows.delete(id);
      db?.prepare('DELETE FROM tunnel_enrolments WHERE id = ?').run(id);
      return { id, port: row.port };
    },

    /**
     * Revoked enrolments whose port is still held (revoked less than REVOKED_PORT_HOLD_MS ago): the reaper ends any
     * live tunnel session on them. After the hold the port may belong to another worker, so it is not listed.
     */
    revoked() {
      const t = now();
      return [...rows.values()].filter(r => inHold(r, t)).map(r => ({ id: r.id, port: r.port, revokedAt: r.revokedAt }));
    },

    /** Enrolments without secrets or key material. */
    list() {
      const t = now();
      return [...rows.values()].map(r => ({
        id: r.id,
        port: r.port,
        fingerprint: r.fingerprint,
        keyExpiresAt: new Date(r.keyExpiresAt).toISOString(),
        keyExpired: r.keyExpiresAt <= t,
        graceUntil: r.graceUntil > t ? new Date(r.graceUntil).toISOString() : null,
        revoked: r.revokedAt !== null,
        revokedAt: r.revokedAt === null ? null : new Date(r.revokedAt).toISOString(),
        createdAt: new Date(r.createdAt).toISOString(),
      })).sort((a, b) => a.port - b.port);
    },

    get(id) {
      return rows.get(id) ?? null;
    },

    range,

    close() {
      db?.close();
      db = null;
    },
  };
  return registry;
}

/**
 * The authorized_keys lines sshd should accept for this fingerprint, as one text block.
 * Each line only lets the key listen on its own port on `bind`, and runs nothing.
 * @param {{ port: number, publicKey: string }[]} entries  From validKeysFor().
 * @param {string} [bind]  The address the tunnels listen on, on the sshd host.
 */
export function authorizedKeysText(entries, bind = '127.0.0.1') {
  return entries.map(e => `restrict,port-forwarding,permitlisten="${bind}:${e.port}",command="/bin/false" ${e.publicKey}\n`).join('');
}

/** @typedef {{ id: string, secretHash: Buffer, publicKey: string, fingerprint: string, port: number, keyExpiresAt: number, graceKey: string | null, graceFingerprint: string | null, graceUntil: number, revokedAt: number | null, createdAt: number }} Row */

function fromDb(r) {
  return {
    id: r.id,
    secretHash: Buffer.from(r.secret_hash),
    publicKey: r.public_key,
    fingerprint: r.fingerprint,
    port: r.port,
    keyExpiresAt: Number(r.key_expires_at),
    graceKey: r.grace_key ?? null,
    graceFingerprint: r.grace_fingerprint ?? null,
    graceUntil: Number(r.grace_until),
    revokedAt: r.revoked_at === null ? null : Number(r.revoked_at),
    createdAt: Number(r.created_at),
  };
}
