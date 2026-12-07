// Isolated executors: a job runs in a forked Node child process instead of the worker process.
//
// A crash, an out-of-memory error or a hang costs that one job: the child is killed and the job fails with a
// FleetError, while the worker and its other jobs carry on. Cancel and timeout send the child an abort over IPC and
// kill it after KILL_GRACE_MS if it does not exit by itself.
//
// Descriptor (in JobManager's `executors` map, or the default export of a FFFLEET_EXECUTORS module):
//   { type, isolate: true, module, run?, memoryMb?, timeoutMs? }
//   module      absolute file URL (or path) of the module whose default export lists { type, run } entries.
//               The child imports it by URL, so functions passed programmatically cannot be isolated.
//   memoryMb    V8 heap limit for the child (default 512). Native memory (sharp, poppler) is not counted.
//   timeoutMs   Used when the job spec has no timeoutMs.
//   env         Extra environment variable names to pass to the child (see childEnv).
//   maxStdinBytes  Byte cap of a job's stdin when spec.stdin is true (default 256 MiB). See runIsolated.
//
// The child gets a reduced environment, not the worker's: it parses untrusted input with native code, so tokens and
// cloud keys in the worker's environment must not reach it. See childEnv().
//
// Runtime fields that cannot cross IPC are rebuilt in the child: `s3` from the same settings, `fetch` as the
// global one. `cache` is not shared (two processes must not share the input cache index), so rt.cache is null.
// `transfer`, `progress`, `stderr` and `setState` are forwarded to the parent.
import { fork } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { FleetError } from './job-record.js';
import { redactSecrets } from './executor.js';

const KILL_GRACE_MS = 5000;
const DEFAULT_MAX_STDIN_BYTES = 256 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;
const CHILD = fileURLToPath(new URL('./isolate-child.js', import.meta.url));
// Variables the child may inherit. Matched case-insensitively, so Windows' "Path" and "PATH" both pass.
const CHILD_ENV_NAMES = new Set(['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NODE_ENV']);
const CHILD_ENV_PREFIXES = ['LC_', 'VIPS_'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OUT_OF_MEMORY = /heap out of memory|Allocation failed - JavaScript heap|ERR_WORKER_OUT_OF_MEMORY/i;

/**
 * The environment an isolated child is forked with: the system variables a program needs to run (PATH, HOME, locale,
 * time zone, temp dirs, Windows system paths), VIPS_* tuning, and the names in `allow` (the descriptor's `env`
 * list). Everything else is dropped, so worker tokens, cloud keys and client secrets stay in the parent.
 * @param {Record<string, string | undefined>} env   the parent's environment (process.env)
 * @param {string[]} [allow]                          extra variable names to pass through
 * @returns {Record<string, string>}
 */
export function childEnv(env, allow = []) {
  const wanted = new Set(allow.map(n => n.toUpperCase()));
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (CHILD_ENV_NAMES.has(upper) || wanted.has(upper) || CHILD_ENV_PREFIXES.some(p => upper.startsWith(p))) out[name] = value;
  }
  return out;
}

/**
 * Checks an isolated executor descriptor and returns the executor function the JobManager calls.
 * @param {{ type?: string, isolate?: boolean, module?: string | URL, memoryMb?: number, timeoutMs?: number, env?: string[], maxStdinBytes?: number }} desc
 * @param {{ s3?: object | null }} context   S3 settings to rebuild in the child (plain config, not a client).
 */
export function isolatedExecutor(desc, { s3 = null } = {}) {
  if (typeof desc.type !== 'string' || desc.type === '') throw new Error('isolated executor needs a type');
  if (!desc.module) throw new Error(`isolated executor "${desc.type}" needs a module (file URL of the module that exports it)`);
  const module = String(desc.module);
  if (!module.startsWith('file:')) throw new Error(`isolated executor "${desc.type}": module must be a file: URL, got ${module}`);
  const memoryMb = desc.memoryMb ?? 512;
  if (!Number.isInteger(memoryMb) || memoryMb < 16) throw new Error(`isolated executor "${desc.type}": memoryMb must be an integer of at least 16`);
  const timeoutMs = desc.timeoutMs ?? null;
  const env = desc.env ?? [];
  if (!Array.isArray(env) || env.some(n => typeof n !== 'string' || !ENV_NAME.test(n))) {
    throw new Error(`isolated executor "${desc.type}": env must be a list of environment variable names`);
  }
  const maxStdinBytes = desc.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  if (!Number.isInteger(maxStdinBytes) || maxStdinBytes < 1) throw new Error(`isolated executor "${desc.type}": maxStdinBytes must be a positive integer`);
  const type = desc.type;
  return (spec, rt) => runIsolated(spec, rt, { type, module, memoryMb, timeoutMs, s3, env, maxStdinBytes });
}

/** True when an executor map entry asks for isolation. */
export const isIsolated = entry => Boolean(entry && typeof entry === 'object' && entry.isolate === true);

/**
 * Runs one job in a child process. Resolves with the executor's result; rejects with a FleetError.
 *
 * With spec.stdin, the job's stdin is a file: the parent opens `<workDir>/stdin.bin` and hands rt.attachStdin a
 * writable at once, so the job API's /stdin writes land there. Bytes are counted against maxStdinBytes (over the cap
 * the job fails with INPUT_TOO_LARGE, 413). The child gets its start message only after stdin is closed, with
 * `stdinPath`, so an executor never reads a partial input. Cancel and timeout still apply while it waits.
 * @returns {Promise<any>}
 */
export function runIsolated(spec, rt, { type, module, memoryMb, timeoutMs, s3, env = [], maxStdinBytes = DEFAULT_MAX_STDIN_BYTES }) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: [`--max-old-space-size=${memoryMb}`],
      serialization: 'json',
      env: childEnv(process.env, env),
    });

    let settled = false;
    let killTimer = null;
    let stderr = '';
    let limitTimer = null;
    const secrets = spec.redact ?? [];
    let stdinSink = null;
    let stdinDone = Promise.resolve();
    let stdinPath = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(limitTimer);
      rt.signal.removeEventListener('abort', onAbort);
      // A stdin still open (cancel, timeout, crash) is closed without being finished; its file is closed with it.
      if (stdinSink && !stdinSink.writableFinished) stdinSink.destroy();
      fn(value);
    };

    // Stops the child: a cooperative abort first, SIGKILL after the grace period.
    const stop = reason => {
      if (!child.killed && child.exitCode === null && child.signalCode === null) {
        try {
          child.send({ t: 'abort', code: reason?.code ?? 'CANCELLED', message: reason?.message ?? 'cancelled' });
        } catch {
          // The channel is already closed; the kill below still applies.
        }
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      const reason = rt.signal.reason instanceof Error ? rt.signal.reason : new FleetError('CANCELLED', 'cancelled');
      stop(reason);
      finish(reject, reason);
    };

    if (rt.signal.aborted) {
      onAbort();
      return;
    }
    rt.signal.addEventListener('abort', onAbort, { once: true });

    // The job spec's own timeoutMs is enforced by the JobManager; this one only applies when the spec has none.
    if (timeoutMs && !spec.timeoutMs) {
      limitTimer = setTimeout(() => {
        const err = new FleetError('TIMEOUT', `isolated executor "${type}" timed out after ${timeoutMs} ms`);
        stop(err);
        finish(reject, err);
      }, timeoutMs);
    }

    if (spec.stdin) {
      stdinPath = join(rt.workDir, 'stdin.bin');
      const file = createWriteStream(stdinPath);
      // A disk error (or the file closing under a pending write) ends the sink, which fails the job below.
      file.on('error', err => stdinSink.destroy(err));
      let received = 0;
      stdinSink = new Writable({
        write(chunk, _encoding, cb) {
          received += chunk.byteLength;
          if (received > maxStdinBytes) {
            cb(new FleetError('INPUT_TOO_LARGE', `stdin is larger than its limit of ${maxStdinBytes} bytes`, { status: 413, details: { limit: maxStdinBytes } }));
            return;
          }
          if (file.write(chunk)) cb();
          else file.once('drain', cb);
        },
        final(cb) {
          file.end(cb);
        },
        destroy(err, cb) {
          file.destroy();
          cb(err);
        },
      });
      // A write over the cap ends the job. The writer sees the error on its own write callback too.
      stdinSink.on('error', err => {
        if (settled) return;
        const reason = err instanceof FleetError ? err : new FleetError('STDIN_FAILED', `could not write the job's stdin: ${err.message}`);
        stop(reason);
        finish(reject, reason);
      });
      stdinDone = new Promise(resolve => stdinSink.once('finish', resolve));
      rt.attachStdin(stdinSink);
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => {
      stderr = redactSecrets(stderr + d, secrets).slice(-STDERR_TAIL_BYTES);
      rt.stderr?.(stderr.trim());
    });

    child.once('spawn', () => {
      rt.setState('running', { pid: child.pid });
      stdinDone.then(() => {
        if (settled) return;
        try {
          child.send({ t: 'start', type, module, spec, workDir: rt.workDir, ffmpegPath: rt.ffmpegPath ?? null, s3, stdinPath });
        } catch {
          // The channel closed meanwhile; the exit handler reports the job.
        }
      });
    });

    child.on('message', msg => {
      if (!msg || typeof msg !== 'object' || settled) return;
      switch (msg.t) {
        case 'state': rt.setState(msg.state); break;
        case 'progress': rt.progress(msg.progress); break;
        case 'transfer': rt.transfer?.(msg.direction, msg.scheme, msg.bytes); break;
        case 'done': finish(resolve, msg.result); break;
        case 'error':
          finish(reject, new FleetError(msg.code || 'EXECUTOR_ERROR', msg.message || 'isolated executor failed', {
            status: msg.status ?? 500,
            ...(msg.details !== undefined ? { details: msg.details } : {}),
          }));
          break;
        default: break;
      }
    });

    child.once('error', err => {
      finish(reject, new FleetError('SPAWN_FAILED', `could not start isolated executor "${type}": ${err.message}`));
    });

    child.once('exit', (code, signal) => {
      clearTimeout(killTimer);
      if (settled) return;
      const tail = stderr.trim() || null;
      const oom = tail !== null && OUT_OF_MEMORY.test(tail);
      const what = oom ? `ran out of memory (limit ${memoryMb} MB)` : `exited unexpectedly (code ${code}, signal ${signal})`;
      finish(reject, new FleetError(oom ? 'EXECUTOR_OUT_OF_MEMORY' : 'EXECUTOR_CRASHED', `isolated executor "${type}" ${what}`, {
        details: { exitCode: code ?? null, signal: signal ?? null, stderrTail: tail },
      }));
    });
  });
}
