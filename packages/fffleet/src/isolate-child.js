// Child side of isolated executors (see isolate.js). Started with fork(); talks to the parent over IPC only.
//
// Parent -> child: { t: 'start', type, module, spec, workDir, ffmpegPath, s3, stdinPath } once, then { t: 'abort', code, message }.
//                  stdinPath is set when spec.stdin is true: the file holding the job's whole stdin (see isolate.js).
// Child -> parent: { t: 'state' | 'progress' | 'transfer' | 'stderr' }, then exactly one of
//                  { t: 'done', result } or { t: 'error', code, message, status, details }.
import { FleetError } from './job-record.js';
import { createS3Client } from './s3.js';

const send = (msg, cb) => {
  if (process.send) process.send(msg, cb);
  else cb?.();
};

const controller = new AbortController();
let started = false;

// The worker is gone (its IPC channel closed): stop the job and exit. The timer is a fallback for an executor that
// ignores the abort, so the child cannot outlive the worker that started it.
process.on('disconnect', () => {
  controller.abort(new FleetError('CANCELLED', 'the worker disconnected'));
  setTimeout(() => process.exit(1), 2000).unref();
});

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'abort') {
    controller.abort(new FleetError(msg.code || 'CANCELLED', msg.message || 'cancelled'));
    // Aborted before the start message (the job was still waiting for its stdin): there is no run to finish.
    if (!started) process.exit(0);
    return;
  }
  if (msg.t !== 'start' || started) return;
  started = true;
  await run(msg);
});

async function run(msg) {
  const rt = {
    workDir: msg.workDir,
    signal: controller.signal,
    ffmpegPath: msg.ffmpegPath ?? undefined,
    stdinPath: msg.stdinPath ?? undefined,
    s3: msg.s3 ? createS3Client(msg.s3) : null,
    cache: null,
    setState: state => send({ t: 'state', state }),
    progress: progress => send({ t: 'progress', progress }),
    stderr: tail => send({ t: 'stderr', tail }),
    attachStdin: () => {},
    attachStdout: () => {},
    transfer: (direction, scheme, bytes) => send({ t: 'transfer', direction, scheme, bytes }),
  };

  let outcome;
  try {
    const mod = await import(msg.module);
    const entry = [mod.default].flat().find(e => e && e.type === msg.type);
    if (!entry || typeof entry.run !== 'function') throw new FleetError('INTERNAL', `module does not export executor "${msg.type}"`);
    // A cancel can overtake the start message. An executor must not begin an aborted job.
    if (controller.signal.aborted) throw controller.signal.reason;
    const result = await entry.run(msg.spec, rt);
    outcome = { t: 'done', result: result ?? {} };
  } catch (err) {
    const reason = controller.signal.aborted ? controller.signal.reason : err;
    outcome = {
      t: 'error',
      code: reason?.code ?? 'INTERNAL',
      message: reason?.message ?? String(reason),
      status: reason?.status ?? 500,
      details: serializable(reason?.details),
    };
  }
  // Exit after the parent has the outcome, so the message is not lost.
  send(outcome, () => process.exit(0));
}

function serializable(details) {
  if (details === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(details));
  } catch {
    return undefined;
  }
}
