// Job contract v1: the spec a client submits and the states a job moves through.
// The same rules are applied by the local runner, the worker and the orchestrator.

export const CONTRACT_VERSION = 1;

export const KINDS = Object.freeze(['stream', 'batch']);

export const STATES = Object.freeze([
  'queued', 'assigned', 'staging', 'running', 'uploading', 'succeeded', 'failed', 'cancelled',
]);

const FINAL = new Set(['succeeded', 'failed', 'cancelled']);

/** @param {string} state */
export function isFinal(state) {
  return FINAL.has(state);
}

/** Schemes a worker can stage or write itself. */
export const FILE_SCHEMES = Object.freeze(['file:']);
/** Fetched before a batch job starts, uploaded (HTTP PUT) after it ends; passed through for streams. */
export const HTTP_SCHEMES = Object.freeze(['http:', 'https:']);
/** Handed to ffmpeg as they are (live sources and destinations). */
export const PASSTHROUGH_SCHEMES = Object.freeze(['rtmp:', 'rtmps:', 'srt:', 'udp:', 'tcp:', 'rtsp:', 'rtp:']);
/**
 * Object storage, staged by a worker that holds the credentials (batch jobs only).
 * s3://bucket/key is one object; s3://bucket/prefix/ (trailing slash) is an output folder.
 */
export const OBJECT_SCHEMES = Object.freeze(['s3:']);
/**
 * Batch outputs only: the result comes back in the job snapshot instead of an endpoint.
 * JSON (`contentType: application/json`) is returned as `data`, anything else as `base64`.
 * A result over `maxBytes` fails the job with OUTPUT_TOO_LARGE; it is never truncated.
 */
export const INLINE_SCHEME = 'inline:';
export const INLINE_DEFAULT_MAX_BYTES = 1024 * 1024;
export const INLINE_MAX_BYTES = 8 * 1024 * 1024;
/** Capability a worker reports when it can return inline outputs; jobs with one require it. */
export const INLINE_CAPABILITY = 'result:inline';

const ALL_SCHEMES = new Set([...FILE_SCHEMES, ...HTTP_SCHEMES, ...PASSTHROUGH_SCHEMES, ...OBJECT_SCHEMES, INLINE_SCHEME]);

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CLASS_RE = /^[a-z0-9_-]{1,32}$/;
const PLACEHOLDER_RE = /\{\{(input|inputdir|output):([^}]*)\}\}/g;

export class ContractError extends Error {
  /** @param {{ path: string, message: string }[]} errors */
  constructor(errors) {
    super(`invalid job spec: ${errors.map(e => `${e.path}: ${e.message}`).join('; ')}`);
    this.name = 'ContractError';
    this.code = 'INVALID_SPEC';
    this.status = 422;
    this.errors = errors;
  }
}

/**
 * Validates a job spec and returns it with defaults filled in.
 * Unknown top-level fields are dropped so idempotency checks compare like with like.
 *
 * @param {unknown} input
 * @returns {{ ok: true, spec: import('./types.js').JobSpec } | { ok: false, errors: { path: string, message: string }[] }}
 */
export function validateSpec(input) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ path: '', message: 'spec must be an object' }] };
  }
  const s = /** @type {Record<string, any>} */ (input);

  const contract = s.contract ?? CONTRACT_VERSION;
  if (contract !== CONTRACT_VERSION) err('contract', `unsupported contract version ${contract}; this build speaks ${CONTRACT_VERSION}`);

  if (s.id !== undefined && (typeof s.id !== 'string' || !ID_RE.test(s.id))) {
    err('id', 'must be 1-128 characters of A-Z a-z 0-9 . _ : -');
  }
  if (!KINDS.includes(s.kind)) err('kind', `must be one of ${KINDS.join(', ')}`);

  const type = s.type ?? 'ffmpeg';
  if (typeof type !== 'string' || !NAME_RE.test(type)) err('type', 'must be a short name such as "ffmpeg"');

  const cls = s.class ?? 'default';
  if (typeof cls !== 'string' || !CLASS_RE.test(cls)) err('class', 'must be 1-32 characters of a-z 0-9 _ -');

  const priority = s.priority ?? 0;
  if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) err('priority', 'must be an integer from -1000 to 1000');

  // Ordered worker IDs; when set, this list is also a placement allowlist.
  const workerPreference = s.workerPreference;
  if (workerPreference !== undefined && (!Array.isArray(workerPreference)
    || workerPreference.length === 0
    || workerPreference.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)
    || new Set(workerPreference).size !== workerPreference.length)) {
    err('workerPreference', 'must be a non-empty array of unique worker IDs (1-128 characters each)');
  }

  const owner = s.owner ?? '';
  if (typeof owner !== 'string' || owner.length > 256) err('owner', 'must be a string of at most 256 characters');

  const timeoutMs = s.timeoutMs ?? null;
  if (timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) err('timeoutMs', 'must be a positive integer');

  const stdin = s.stdin ?? false;
  if (typeof stdin !== 'boolean') err('stdin', 'must be a boolean');

  const stdout = s.stdout ?? false;
  if (typeof stdout !== 'boolean') err('stdout', 'must be a boolean');
  else if (stdout && s.kind !== 'stream') err('stdout', 'is only allowed for stream jobs');

  const redact = s.redact ?? [];
  if (!Array.isArray(redact) || redact.length > 10 || redact.some(r => typeof r !== 'string' || r.length < 4 || r.length > 512)) {
    err('redact', 'must be an array of at most 10 strings of 4-512 characters');
  }

  const requires = s.requires ?? [];
  if (!Array.isArray(requires) || requires.some(r => typeof r !== 'string' || !r)) err('requires', 'must be an array of capability strings');

  const labels = s.labels ?? {};
  if (typeof labels !== 'object' || Array.isArray(labels) || Object.values(labels).some(v => typeof v !== 'string')) {
    err('labels', 'must be an object of string values');
  }

  const inputs = normalizeEndpoints(s.inputs, 'inputs', err);
  const outputs = normalizeEndpoints(s.outputs, 'outputs', err);
  checkObjectEndpoints(s.kind, inputs, outputs, err);
  if (s.kind === 'stream') outputs.forEach((o, i) => { if (isInline(o)) err(`outputs[${i}].uri`, 'inline: is only supported for batch jobs'); });

  // Set by a runner that applied a variant (see resolveVariant); a client does not send it.
  const variant = s.variant;
  if (variant !== undefined && (typeof variant !== 'string' || !NAME_RE.test(variant))) err('variant', 'must be 1-64 characters of A-Z a-z 0-9 _ -');

  let ffmpeg;
  if (type === 'ffmpeg') {
    const f = s.ffmpeg;
    if (!f || typeof f !== 'object' || !Array.isArray(f.args) || f.args.length === 0 || f.args.some(a => typeof a !== 'string')) {
      err('ffmpeg.args', 'must be a non-empty array of strings');
    } else {
      const durationMs = f.durationMs ?? null;
      if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs <= 0)) err('ffmpeg.durationMs', 'must be a positive number');
      ffmpeg = { args: [...f.args], durationMs };
      checkPlaceholders(f.args, inputs, outputs, err);
    }
  }

  const variants = s.variants === undefined || errors.length ? undefined : normalizeVariants(s, type, err);

  if (errors.length) return { ok: false, errors };

  /** @type {any} */
  const spec = {
    contract,
    id: s.id,
    kind: s.kind,
    type,
    class: cls,
    priority,
    ...(workerPreference !== undefined ? { workerPreference: [...workerPreference] } : {}),
    owner,
    requires: [...new Set([...requires, ...(hasInlineOutput(outputs, variants) ? [INLINE_CAPABILITY] : [])])].sort(),
    labels: { ...labels },
    timeoutMs,
    stdin,
    stdout,
    inputs,
    outputs,
  };
  if (redact.length) spec.redact = [...new Set(redact)];
  if (ffmpeg) spec.ffmpeg = ffmpeg;
  else if (s[type] !== undefined) spec[type] = s[type];
  if (variant !== undefined) spec.variant = variant;
  if (variants) spec.variants = variants;
  return { ok: true, spec };
}

export const MAX_VARIANTS = 16;
const VARIANT_KEYS = new Set(['name', 'when', 'ffmpeg', 'inputs', 'outputs', 'labels']);

/** The spec a variant produces: its sections replace the base ones, its labels are added. */
function mergeVariant(base, v, type) {
  const out = { ...base };
  delete out.variants;
  delete out.variant;
  for (const k of ['ffmpeg', 'inputs', 'outputs']) if (v[k] !== undefined) out[k] = v[k];
  if (type !== 'ffmpeg' && v[type] !== undefined) out[type] = v[type];
  if (v.labels !== undefined) out.labels = { ...(base.labels ?? {}), ...v.labels };
  return out;
}

/** Checks `variants` and that each one, merged over the base, is a valid spec. */
function normalizeVariants(s, type, err) {
  const list = s.variants;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_VARIANTS) {
    err('variants', `must be a non-empty array of at most ${MAX_VARIANTS} variants`);
    return undefined;
  }
  const names = new Set();
  return list.map((v, i) => {
    const p = `variants[${i}]`;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      err(p, 'must be an object');
      return null;
    }
    for (const k of Object.keys(v)) {
      if (!VARIANT_KEYS.has(k) && !(k === type && type !== 'ffmpeg')) err(`${p}.${k}`, `a variant may only set name, when, ffmpeg, inputs, outputs, labels${type !== 'ffmpeg' ? ` or ${type}` : ''}`);
    }
    const name = v.name ?? `variant-${i}`;
    if (typeof name !== 'string' || !NAME_RE.test(name)) err(`${p}.name`, 'must be 1-64 characters of A-Z a-z 0-9 _ -');
    else if (names.has(name)) err(`${p}.name`, `duplicate name "${name}"`);
    names.add(name);

    const w = v.when;
    const when = {};
    if (!w || typeof w !== 'object' || Array.isArray(w)) err(`${p}.when`, 'must be an object with workers and/or capabilities');
    else {
      for (const k of Object.keys(w)) if (k !== 'workers' && k !== 'capabilities') err(`${p}.when.${k}`, 'unknown condition (known: workers, capabilities)');
      for (const k of ['workers', 'capabilities']) {
        if (w[k] === undefined) continue;
        const arr = w[k];
        if (!Array.isArray(arr) || !arr.length || arr.some(x => typeof x !== 'string' || !x.trim() || x.length > 128)) {
          err(`${p}.when.${k}`, 'must be a non-empty array of strings (1-128 characters each)');
        } else when[k] = [...new Set(arr)];
      }
      if (w.workers === undefined && w.capabilities === undefined) err(`${p}.when`, 'needs workers and/or capabilities');
    }

    if (v.labels !== undefined && (!v.labels || typeof v.labels !== 'object' || Array.isArray(v.labels))) {
      err(`${p}.labels`, 'must be an object of string values');
      return null;
    }
    const merged = validateSpec(mergeVariant(s, v, type));
    if (!merged.ok) for (const e of merged.errors) err(`${p}.${e.path}`, e.message);

    const out = { name, when };
    if (merged.ok) {
      for (const k of ['ffmpeg', 'inputs', 'outputs']) if (v[k] !== undefined) out[k] = merged.spec[k];
      if (type !== 'ffmpeg' && v[type] !== undefined) out[type] = v[type];
      if (v.labels !== undefined) out.labels = { ...v.labels };
    }
    return out;
  });
}

/**
 * Picks the first variant whose `when` fits a worker and returns the spec to run there.
 * `when.workers` matches any listed worker ID, `when.capabilities` needs all listed capabilities; both must hold when both are set.
 * Without a matching variant the base spec is used. The returned spec has no `variants`; `variant` names the one applied.
 * @param {import('./types.js').JobSpec} spec   A validated spec.
 * @param {{ workerId?: string | null, capabilities?: Iterable<string> }} worker
 * @returns {{ spec: import('./types.js').JobSpec, variant: string | null }}
 */
export function resolveVariant(spec, { workerId = null, capabilities = [] } = {}) {
  if (!spec.variants) return { spec, variant: spec.variant ?? null };
  const caps = capabilities instanceof Set ? capabilities : new Set(capabilities);
  const v = spec.variants.find(x => (!x.when.workers || (workerId !== null && x.when.workers.includes(workerId)))
    && (!x.when.capabilities || x.when.capabilities.every(c => caps.has(c))));
  const resolved = /** @type {any} */ (mergeVariant(spec, v ?? {}, spec.type));
  if (v) resolved.variant = v.name;
  return { spec: resolved, variant: v ? v.name : null };
}

/** Like validateSpec but throws a ContractError. */
export function parseSpec(input) {
  const r = validateSpec(input);
  if (!r.ok) throw new ContractError(r.errors);
  return r.spec;
}

function normalizeEndpoints(list, path, err) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    err(path, 'must be an array');
    return [];
  }
  const seen = new Set();
  return list.map((e, i) => {
    const p = `${path}[${i}]`;
    if (!e || typeof e !== 'object') {
      err(p, 'must be an object');
      return {};
    }
    if (typeof e.name !== 'string' || !NAME_RE.test(e.name)) err(`${p}.name`, 'must be 1-64 characters of A-Z a-z 0-9 _ -');
    else if (seen.has(e.name)) err(`${p}.name`, `duplicate name "${e.name}"`);
    seen.add(e.name);
    let url;
    try {
      url = new URL(e.uri);
    } catch {
      err(`${p}.uri`, 'must be an absolute URI');
    }
    if (url && !ALL_SCHEMES.has(url.protocol)) err(`${p}.uri`, `scheme ${url.protocol} is not supported`);
    const out = { name: e.name, uri: e.uri };
    if (e.contentType !== undefined) {
      if (typeof e.contentType !== 'string') err(`${p}.contentType`, 'must be a string');
      else out.contentType = e.contentType;
    }
    if (url?.protocol === INLINE_SCHEME) {
      if (path === 'inputs') err(`${p}.uri`, 'inline: is only valid for outputs');
      const max = e.maxBytes ?? INLINE_DEFAULT_MAX_BYTES;
      if (!Number.isInteger(max) || max < 1 || max > INLINE_MAX_BYTES) err(`${p}.maxBytes`, `must be an integer from 1 to ${INLINE_MAX_BYTES}`);
      else out.maxBytes = max;
    } else if (e.maxBytes !== undefined) {
      err(`${p}.maxBytes`, 'is only valid on an inline: output');
    }
    return out;
  });
}

/** True for an output whose result comes back inline. */
export function isInline(endpoint) {
  return typeof endpoint?.uri === 'string' && endpoint.uri.startsWith(INLINE_SCHEME);
}

/** Whether the base outputs or any variant's outputs return a result inline (such a job needs INLINE_CAPABILITY). */
function hasInlineOutput(outputs, variants) {
  return outputs.some(isInline) || (variants ?? []).some(v => (v.outputs ?? []).some(isInline));
}

/**
 * The part of an output that is kept after the job ends (snapshots, lists, the orchestrator's state file):
 * an inline result's `data` and `base64` are dropped, its size and type stay.
 * @template {{ data?: unknown, base64?: string }} T
 * @param {T} output
 * @returns {Omit<T, 'data' | 'base64'>}
 */
export function withoutInlinePayload(output) {
  if (!output || typeof output !== 'object' || (!('data' in output) && !('base64' in output))) return output;
  const { data, base64, ...rest } = output;
  return rest;
}

function checkObjectEndpoints(kind, inputs, outputs, err) {
  const check = (list, path, isOutput) => list.forEach((e, i) => {
    let url;
    try {
      url = new URL(e.uri);
    } catch {
      return;
    }
    if (url.protocol !== 's3:') return;
    const p = `${path}[${i}].uri`;
    if (kind === 'stream') err(p, 's3: is only supported for batch jobs');
    if (!url.hostname) err(p, 's3: URIs need a bucket: s3://bucket/key');
    const key = url.pathname.replace(/^\//, '');
    const rootFolder = isOutput && url.pathname === '/';
    if (!key && !rootFolder) err(p, 's3: URIs need a key: s3://bucket/key');
    else if (key.endsWith('/') && !isOutput) err(p, 'an input must name one object, not a folder');
  });
  check(inputs, 'inputs', false);
  check(outputs, 'outputs', true);
}

/**
 * Capabilities a job needs beyond its `requires`: `type:<type>`, plus `scheme:s3` when it uses s3: URIs.
 * @param {{ type: string, inputs: { uri: string }[], outputs: { uri: string }[] }} spec
 */
export function implicitRequirements(spec) {
  const reqs = [`type:${spec.type}`];
  const schemes = new Set([...spec.inputs, ...spec.outputs].map(e => {
    try {
      return new URL(e.uri).protocol;
    } catch {
      return null;
    }
  }));
  for (const scheme of OBJECT_SCHEMES) if (schemes.has(scheme)) reqs.push(`scheme:${scheme.slice(0, -1)}`);
  return reqs;
}

function checkPlaceholders(args, inputs, outputs, err) {
  const names = { input: new Set(inputs.map(i => i.name)), inputdir: new Set(inputs.map(i => i.name)), output: new Set(outputs.map(o => o.name)) };
  args.forEach((arg, i) => {
    for (const m of arg.matchAll(PLACEHOLDER_RE)) {
      if (!names[m[1]].has(m[2])) err(`ffmpeg.args[${i}]`, `${m[0]} names no ${m[1]}`);
    }
  });
}

/**
 * Replaces {{input:name}}, {{inputdir:name}} (the directory holding that input) and {{output:name}} in every argument.
 * @param {string[]} args
 * @param {{ input: Record<string, string>, output: Record<string, string>, inputdir?: Record<string, string> }} values
 */
export function resolvePlaceholders(args, values) {
  return args.map(arg => arg.replace(PLACEHOLDER_RE, (whole, kind, name) => {
    const v = values[kind]?.[name];
    if (v === undefined) throw new Error(`unresolved placeholder ${whole}`);
    return v;
  }));
}

/** JSON with sorted keys, used to compare two specs for idempotent submission. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
