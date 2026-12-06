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
//
// Runtime fields that cannot cross IPC are rebuilt in the child: `s3` from the same settings, `fetch` as the
// global one. `cache` is not shared (two processes must not share the input cache index), so rt.cache is null.
// `transfer`, `progress`, `stderr` and `setState` are forwarded to the parent.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FleetError } from './job-record.js';
import { redactSecrets } from './executor.js';

const KILL_GRACE_MS = 5000;
const STDERR_TAIL_BYTES = 8 * 1024;
const CHILD = fileURLToPath(new URL('./isolate-child.js', import.meta.url));
const OUT_OF_MEMORY = /heap out of memory|Allocation failed - JavaScript heap|ERR_WORKER_OUT_OF_MEMORY/i;

/**
 * Checks an isolated executor descriptor and returns the executor function the JobManager calls.
 * @param {{ type?: string, isolate?: boolean, module?: string | URL, memoryMb?: number, timeoutMs?: number }} desc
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
  const type = desc.type;
  return (spec, rt) => runIsolated(spec, rt, { type, module, memoryMb, timeoutMs, s3 });
}

/** True when an executor map entry asks for isolation. */
export const isIsolated = entry => Boolean(entry && typeof entry === 'object' && entry.isolate === true);

/**
 * Runs one job in a child process. Resolves with the executor's result; rejects with a FleetError.
 * @returns {Promise<any>}
 */
export function runIsolated(spec, rt, { type, module, memoryMb, timeoutMs, s3 }) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: [`--max-old-space-size=${memoryMb}`],
      serialization: 'json',
    });

    let settled = false;
    let killTimer = null;
    let stderr = '';
    let limitTimer = null;
    const secrets = spec.redact ?? [];

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(limitTimer);
      rt.signal.removeEventListener('abort', onAbort);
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

    if (timeoutMs) {
      limitTimer = setTimeout(() => {
        const err = new FleetError('TIMEOUT', `isolated executor "${type}" timed out after ${timeoutMs} ms`);
        stop(err);
        finish(reject, err);
      }, timeoutMs);
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => {
      stderr = redactSecrets(stderr + d, secrets).slice(-STDERR_TAIL_BYTES);
      rt.stderr?.(stderr.trim());
    });

    child.once('spawn', () => {
      rt.setState('running', { pid: child.pid });
      child.send({ t: 'start', type, module, spec, workDir: rt.workDir, ffmpegPath: rt.ffmpegPath ?? null, s3 });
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
