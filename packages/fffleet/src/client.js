import { randomUUID } from 'node:crypto';
import { getStream } from './http-stream.js';
import { EventEmitter } from 'node:events';
import { isFinal, parseSpec } from './contract.js';
import { detectCapabilities } from './capabilities.js';
import { JobManager } from './job-manager.js';
import { FleetError } from './job-record.js';
import { createTokenProvider } from './auth.js';
import { followJobEvents } from './sse.js';

/**
 * A handle to one submitted job, local or remote.
 * Events: 'event' (every JobEvent), 'state' (state, event), 'progress' (progress, event), 'stderr' (newest ffmpeg stderr lines, event).
 * `done` resolves with the final snapshot whatever the outcome; check `state`.
 */
export class JobHandle extends EventEmitter {
  constructor(id, where) {
    super();
    this.id = id;
    /** 'local' or 'remote' */
    this.where = where;
    this.state = 'queued';
    /** @type {import('./types.js').JobSnapshot | null} */
    this.snapshot = null;
    /** The newest stderr lines ffmpeg wrote while the job runs (null until it writes any). */
    this.stderrTail = null;
    /** Name of the spec variant chosen where the job runs (known from the 'assigned' event), or null for the base spec. */
    this.variant = null;
    let resolve, reject;
    /** @type {Promise<import('./types.js').JobSnapshot>} */
    this.done = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.done.catch(() => {});
    this._resolve = resolve;
    this._reject = reject;
  }

  _event(event) {
    if (event.variant !== undefined) this.variant = event.variant;
    this.emit('event', event);
    if (event.progress) this.emit('progress', event.progress, event);
    if (event.stderrTail) {
      this.stderrTail = event.stderrTail;
      this.emit('stderr', event.stderrTail, event);
    }
    if (event.state !== this.state) {
      this.state = event.state;
      this.emit('state', event.state, event);
    }
  }

  /** Cancels or stops the job. */
  cancel() {
    return this._cancel();
  }

  /**
   * Opens ffmpeg's stdout (spec.stdout must be true) as a Readable. One reader per job; it ends with the job.
   * @returns {Promise<import('node:stream').Readable>}
   */
  stdout() {
    return this._stdout();
  }

  /** Closes the job's stdin (EOF for ffmpeg), after the last write. */
  endStdin() {
    return this._endStdin();
  }

  /** Writes to the job's stdin (spec.stdin must be true). */
  write(data) {
    return this._write(typeof data === 'string' ? Buffer.from(data) : data);
  }
}

/**
 * Creates a client. With no `url` every job runs on this machine. With a `url` (a worker or an
 * orchestrator, same API) jobs go there. `url` may be a list, in order of preference: a job goes to the
 * first one that answers, and a job already submitted stays where it is. If none can be reached and
 * `fallback` is 'local', the job runs here instead.
 *
 * @param {object} [opts]
 * @param {string | string[]} [opts.url]    One URL, or an ordered list (primary first, then fallbacks).
 * @param {string} [opts.token]            A static bearer token.
 * @param {string} [opts.clientId]          With clientSecret: log in at the orchestrator (POST /v1/auth/token) instead of using a static token.
 * @param {string} [opts.clientSecret]
 * @param {string} [opts.tokenUrl]          With clientId/clientSecret: an OAuth2 token endpoint of an external issuer instead of the orchestrator's.
 * @param {string} [opts.tokenResource]     Resource indicator (RFC 8707) sent with the token request.
 * @param {string} [opts.scope]             Narrow the token to some of the client's scopes, e.g. 'jobs'.
 * @param {'local' | 'none'} [opts.fallback]
 * @param {ConstructorParameters<typeof JobManager>[0]} [opts.local]   Options for the local runner.
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.requestTimeoutMs]
 */
export function createFleet({ url, token, clientId, clientSecret, tokenUrl, tokenResource, scope, fallback = 'local', local = {}, fetch: f = globalThis.fetch, requestTimeoutMs = 10000 } = {}) {
  // Ordered. A token issued by one orchestrator is not accepted by another (each has its own signing key), so each gets its own login.
  const bases = (Array.isArray(url) ? url : url ? [url] : []).map(u => String(u).replace(/\/+$/, ''));
  const logins = new Map();
  const loginFor = b => {
    if (!((b || tokenUrl) && clientId && clientSecret)) return null;
    if (!logins.has(b)) logins.set(b, createTokenProvider({ url: b, tokenUrl, resource: tokenResource, clientId, clientSecret, scope, fetch: f, timeoutMs: requestTimeoutMs }));
    return logins.get(b);
  };
  const authHeaders = async (b, refresh = false) => {
    const login = loginFor(b);
    if (login) return { authorization: `Bearer ${await login.get({ refresh })}` };
    return token ? { authorization: `Bearer ${token}` } : {};
  };
  // "Unreachable" means the next orchestrator in the list may still take the job; an answer such as 401 or 400 is final.
  const isUnreachable = err => !(err instanceof FleetError) || err.status === 503 || err.status === 502;
  let manager = null;
  const localManager = () => (manager ??= new JobManager(local));
  const controllers = new Set();

  async function request(b, method, path, body, extraHeaders = {}) {
    const login = loginFor(b);
    for (let attempt = 0; ; attempt++) {
      const res = await f(`${b}${path}`, {
        method,
        headers: { ...(await authHeaders(b, attempt > 0)), ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
        body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // A proxy's HTML error page: report the status, do not blame the JSON.
        if (res.ok) throw new FleetError('BAD_RESPONSE', `${method} ${path} answered with something that is not JSON`, { status: res.status });
      }
      // An expired or revoked token: log in again once.
      if (res.status === 401 && login && attempt === 0) continue;
      if (!res.ok) {
        throw new FleetError(json?.error?.code ?? 'HTTP_ERROR', json?.error?.message ?? `HTTP ${res.status}`, { status: res.status, details: json?.error?.details });
      }
      return json;
    }
  }

  function submitLocal(spec) {
    const m = localManager();
    const { job } = m.submit(spec);
    const handle = new JobHandle(job.id, 'local');
    handle.variant = job.variant ?? null;
    handle._cancel = async () => m.cancel(job.id);
    handle._write = data => m.writeStdin(job.id, data);
    handle._endStdin = () => m.closeStdin(job.id);
    handle._stdout = async () => m.openStdout(job.id);
    m.subscribe(job.id, 0, event => {
      handle._event(event);
      if (isFinal(event.state)) {
        handle.snapshot = m.get(job.id);
        handle._resolve(handle.snapshot);
      }
    });
    return handle;
  }

  async function submitRemote(spec, b) {
    const job = await request(b, 'POST', '/v1/jobs', spec);
    const handle = new JobHandle(job.id, 'remote');
    handle.snapshot = job;
    handle.variant = job.variant ?? null;
    const ac = new AbortController();
    controllers.add(ac);
    const enc = encodeURIComponent(job.id);
    handle._cancel = () => request(b, 'DELETE', `/v1/jobs/${enc}`);
    handle._write = data => request(b, 'POST', `/v1/jobs/${enc}/stdin`, data, { 'content-type': 'application/octet-stream' });
    handle._endStdin = () => request(b, 'POST', `/v1/jobs/${enc}/stdin/close`);
    handle._stdout = async () => getStream(`${b}/v1/jobs/${enc}/stdout`, { headers: await authHeaders(b), signal: ac.signal });
    followJobEvents({ url: `${b}/v1/jobs/${enc}/events`, headers: () => authHeaders(b), signal: ac.signal, fetch: f, onEvent: e => handle._event(e) })
      .then(async () => {
        handle.snapshot = await request(b, 'GET', `/v1/jobs/${enc}`).catch(() => handle.snapshot);
        handle._resolve(handle.snapshot);
      })
      .catch(err => handle._reject(err))
      .finally(() => controllers.delete(ac));
    return handle;
  }

  return {
    /** 'local' when no url is configured, else 'remote'. */
    mode: bases.length ? 'remote' : 'local',

    /**
     * Submits a job and returns its handle.
     * @param {Partial<import('./types.js').JobSpec>} input
     * @returns {Promise<JobHandle>}
     */
    async submit(input) {
      const spec = parseSpec(input);
      // Choose the id here so a retry or a local fallback never runs the same job twice.
      spec.id ??= `job_${randomUUID()}`;
      if (!bases.length) return submitLocal(spec);
      let lastErr = null;
      for (const b of bases) {
        try {
          return await submitRemote(spec, b);
        } catch (err) {
          if (!isUnreachable(err)) throw err;
          lastErr = err;
        }
      }
      if (fallback === 'local') return submitLocal(spec);
      throw lastErr;
    },

    /** Capabilities of the remote side (the first one that answers), or of this machine's runner in local mode. */
    async capabilities() {
      if (!bases.length) return { slots: localManager().stats().pools, capabilities: await detectCapabilities(local.ffmpegPath) };
      let lastErr = null;
      for (const b of bases) {
        try {
          return await request(b, 'GET', '/v1/capabilities');
        } catch (err) {
          if (!isUnreachable(err)) throw err;
          lastErr = err;
        }
      }
      throw lastErr;
    },

    /** Stops following remote jobs and cancels local ones. */
    async close() {
      for (const ac of controllers) ac.abort();
      if (manager) await manager.close();
    },
  };
}
