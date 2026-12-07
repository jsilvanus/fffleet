// Input staging and output delivery shared by the image and PDF executors.
//
// Inputs come from spec.inputs ({ name, uri }). Supported: file: (read as the worker user), http(s): (fetched with
// rt.fetch or the global fetch), s3: (needs the worker's S3 settings). Outputs come from spec.outputs ({ name, uri,
// contentType?, maxBytes? }). Supported: inline: (base64 in the result, or `data` for JSON), file:, s3:, and http(s):
// (PUT). An output with no entry in spec.outputs is inline.
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MiB = 1024 * 1024;
export const DEFAULT_OUTPUT_MAX_BYTES = 8 * MiB;

/**
 * Size limits for staged inputs and delivered outputs. A spec may ask for a smaller input limit (inputs[i].maxBytes)
 * but never a larger one; an output's maxBytes may be set up to the cap for its kind, and a larger value is an
 * INVALID_SPEC error.
 */
export const LIMITS = {
  maxInputBytes: 256 * MiB,
  maxInlineOutputBytes: 64 * MiB,
  maxOutputBytes: 1024 * MiB,
};

/** An error with a fffleet error code. The isolated child reports it to the worker as is. */
export class ExecutorError extends Error {
  constructor(code, message, { status = 422, details } = {}) {
    super(message);
    this.name = 'ExecutorError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export function parseS3(uri) {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) throw new ExecutorError('INVALID_SPEC', `not an s3://bucket/key URI: ${uri}`);
  return { bucket: m[1], key: m[2] };
}

/**
 * The input named `name` in spec.inputs. A job with stdin: true and no input of that name reads its stdin instead:
 * an isolated runner has written it to rt.stdinPath, and the pseudo input is that file (so maxInputBytes applies).
 */
export function findInput(spec, name, rt = {}) {
  const input = (spec.inputs ?? []).find(i => i.name === name);
  if (input) return input;
  if (spec.stdin && rt.stdinPath && existsSync(rt.stdinPath)) return { name, uri: pathToFileURL(rt.stdinPath).href };
  throw new ExecutorError('INVALID_SPEC', `no input named "${name}"`);
}

/** The byte limit for one input: LIMITS.maxInputBytes, lowered by the input's own maxBytes when that is smaller. */
export function inputLimit(input) {
  return Math.min(intIn(input.maxBytes, 1, Number.MAX_SAFE_INTEGER, LIMITS.maxInputBytes, `input "${input.name}" maxBytes`), LIMITS.maxInputBytes);
}

function inputTooLarge(input, limit) {
  return new ExecutorError('INPUT_TOO_LARGE', `input "${input.name}" is larger than its limit of ${limit} bytes`, { status: 413, details: { limit } });
}

/** Makes the input available as a local file and returns its path. */
export async function stageInput(input, rt) {
  const url = new URL(input.uri);
  const limit = inputLimit(input);
  if (url.protocol === 'file:') {
    const path = fileURLToPath(url);
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new ExecutorError('INPUT_FAILED', `input "${input.name}" not found at ${path}`);
    }
    if (info.size > limit) throw inputTooLarge(input, limit);
    return path;
  }
  const dest = join(rt.workDir, 'in', input.name, `file${extname(url.pathname)}`);
  await mkdir(dirname(dest), { recursive: true });
  try {
    if (url.protocol === 's3:') {
      if (!rt.s3) throw new ExecutorError('UNSUPPORTED_SCHEME', 'this runner has no S3 credentials for s3: URIs');
      const { bucket, key } = parseS3(input.uri);
      await rt.s3.getFile(bucket, key, dest, { signal: rt.signal });
      const { size } = await stat(dest);
      if (size > limit) {
        await rm(dest, { force: true });
        throw inputTooLarge(input, limit);
      }
      return dest;
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const res = await (rt.fetch ?? globalThis.fetch)(input.uri, { signal: rt.signal });
      if (!res.ok || !res.body) throw new ExecutorError('INPUT_FAILED', `could not fetch input "${input.name}": HTTP ${res.status}`);
      const declared = res.headers.get('content-length');
      if (declared !== null && Number(declared) > limit) {
        await res.body.cancel().catch(() => {});
        throw inputTooLarge(input, limit);
      }
      // Count the bytes as they stream, so a server that does not declare its length is still stopped at the limit.
      let received = 0;
      const meter = new Transform({
        transform(chunk, _encoding, cb) {
          received += chunk.byteLength;
          if (received > limit) cb(inputTooLarge(input, limit));
          else cb(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(dest));
      } catch (err) {
        await rm(dest, { force: true });
        throw err;
      }
      return dest;
    }
  } catch (err) {
    if (err instanceof ExecutorError) throw err;
    if (rt.signal.aborted) throw rt.signal.reason;
    throw new ExecutorError('INPUT_FAILED', `could not fetch input "${input.name}": ${err.message}`);
  }
  throw new ExecutorError('INVALID_SPEC', `input "${input.name}" has an unsupported scheme ${url.protocol}`);
}

/** The output named `name` in spec.outputs, or an inline one. */
export function outputFor(spec, name) {
  return (spec.outputs ?? []).find(o => o.name === name) ?? { name, uri: 'inline:' };
}

/** The byte limit of one output: its maxBytes (at most the cap for its kind), or the default. */
export function outputLimit(output) {
  const inline = new URL(output.uri).protocol === 'inline:';
  const cap = inline ? LIMITS.maxInlineOutputBytes : LIMITS.maxOutputBytes;
  return intIn(output.maxBytes, 1, cap, DEFAULT_OUTPUT_MAX_BYTES, `output "${output.name}" maxBytes`);
}

/** Checks every output's maxBytes in spec.outputs before any work is done. */
export function checkOutputLimits(spec) {
  for (const output of spec.outputs ?? []) outputLimit(output);
}

/**
 * Delivers the bytes of one output and returns its result entry. Inline outputs carry base64 (or `data` when
 * `json` is given); other outputs are written or uploaded and carry their size.
 */
export async function deliver(output, buf, { contentType, rt, json }) {
  const limit = outputLimit(output);
  if (buf.length > limit) {
    throw new ExecutorError('OUTPUT_TOO_LARGE', `output "${output.name}" is ${buf.length} bytes; its limit is ${limit}`, { details: { bytes: buf.length, maxBytes: limit } });
  }
  const url = new URL(output.uri);
  const entry = { name: output.name, uri: output.uri, bytes: buf.length, contentType };
  if (url.protocol === 'inline:') {
    if (json !== undefined) entry.data = json;
    else entry.base64 = buf.toString('base64');
    return entry;
  }
  if (url.protocol === 'file:') {
    const path = fileURLToPath(url);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, buf);
    return entry;
  }
  if (url.protocol === 's3:') {
    const { bucket, key } = parseS3(output.uri);
    const tmp = join(rt.workDir, 'out', `${output.name}${extname(key)}`);
    await mkdir(dirname(tmp), { recursive: true });
    await writeFile(tmp, buf);
    try {
      await rt.s3.putFile(bucket, key, tmp, { contentType, signal: rt.signal });
    } catch (err) {
      if (rt.signal.aborted) throw rt.signal.reason;
      throw new ExecutorError('UPLOAD_FAILED', `upload of output "${output.name}" failed: ${err.message}`);
    }
    return entry;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    const res = await (rt.fetch ?? globalThis.fetch)(output.uri, {
      method: 'PUT',
      headers: { 'content-type': contentType ?? 'application/octet-stream', 'content-length': String(buf.length) },
      body: buf,
      signal: rt.signal,
    });
    if (!res.ok) throw new ExecutorError('UPLOAD_FAILED', `upload of output "${output.name}" failed: HTTP ${res.status}`);
    return entry;
  }
  throw new ExecutorError('INVALID_SPEC', `output "${output.name}" has an unsupported scheme ${url.protocol}`);
}

/** Checks an output name: it becomes a result name and, for local files, part of a path. */
export function checkName(name, what) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new ExecutorError('INVALID_SPEC', `${what} name must be 1-64 letters, digits, "_" or "-"`);
  }
  return name;
}

/** Integer in [min, max], or the default when absent. */
export function intIn(value, min, max, dflt, what) {
  if (value === undefined || value === null) return dflt;
  if (!Number.isInteger(value) || value < min || value > max) throw new ExecutorError('INVALID_SPEC', `${what} must be an integer from ${min} to ${max}`);
  return value;
}
