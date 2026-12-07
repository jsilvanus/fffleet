// Type declarations for fffleet (job contract v1).

import type { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';

export const CONTRACT_VERSION: 1;
export const KINDS: readonly ['stream', 'batch'];
export const STATES: readonly JobState[];
export const FILE_SCHEMES: readonly string[];
export const HTTP_SCHEMES: readonly string[];
export const PASSTHROUGH_SCHEMES: readonly string[];
export const OBJECT_SCHEMES: readonly string[];
export const MAX_VARIANTS: 16;

export type JobKind = 'stream' | 'batch';
export type JobState = 'queued' | 'assigned' | 'staging' | 'running' | 'uploading' | 'succeeded' | 'failed' | 'cancelled';

export interface Endpoint {
  /** Name used in placeholders: {{input:name}}, {{inputdir:name}} (the directory holding that staged input) and {{output:name}}. */
  name: string;
  /**
   * file:, http(s): (staged for batch jobs), s3://bucket/key (batch jobs; a key ending in "/" is an
   * output folder) or a live scheme such as rtmp:, srt:, udp:.
   */
  uri: string;
  /** Content-Type sent when an http(s) output is uploaded; for an inline: output, the type of its result. */
  contentType?: string;
  /** inline: outputs only: the largest result accepted, in bytes (default 1 MiB, at most 8 MiB). A larger one fails the job. */
  maxBytes?: number;
}

/** What a client submits. Only `kind` and `ffmpeg.args` are required. */
export interface JobSpecInput {
  contract?: 1;
  /** Client-chosen id; resubmitting the same id and spec is a no-op. */
  id?: string;
  kind: JobKind;
  /** Executor type, 'ffmpeg' by default. */
  type?: string;
  /** Slot pool to draw from, 'default' by default. */
  class?: string;
  /** -1000..1000, higher runs first. */
  priority?: number;
  /** Ordered worker IDs. The first eligible worker wins; unlisted workers are excluded. */
  workerPreference?: string[];
  /**
   * Where-dependent versions of this spec (at most 16). After placement the first variant whose `when` fits the
   * chosen worker replaces the base `ffmpeg`, `inputs`, `outputs` and type section and adds its `labels`.
   * Placement itself (requires, class, workerPreference) uses the base spec.
   */
  variants?: SpecVariant[];
  owner?: string;
  /** Capabilities a worker must have, e.g. 'filter:ass', 'encoder:libx264', 'font:DejaVu Sans'. */
  requires?: string[];
  labels?: Record<string, string>;
  timeoutMs?: number | null;
  /** Keep ffmpeg's stdin open for writes through the API. */
  stdin?: boolean;
  /** Stream jobs only: ffmpeg's `pipe:1` is readable through `job.stdout()`. No `-progress` is reported. */
  stdout?: boolean;
  /** Secret values replaced by *** in stderr tails and job events (4-512 characters, at most 10). The spec itself keeps them. */
  redact?: string[];
  inputs?: Endpoint[];
  outputs?: Endpoint[];
  ffmpeg?: { args: string[]; durationMs?: number | null };
  /** For `type: 'ffprobe'`: which sections to print (default format and streams). */
  ffprobe?: { show?: ('format' | 'streams' | 'chapters' | 'programs')[] };
  /** For `type: 'flash-analysis'` (the payload is named after the type): see FlashAnalysisOptions. */
  'flash-analysis'?: FlashAnalysisOptions;
  [section: string]: unknown;
}

export interface SpecVariant {
  /** Reported as `variant` on the job; 'variant-<index>' by default. */
  name?: string;
  /** `workers`: any of these worker IDs. `capabilities`: all of these. Both must hold when both are set. */
  when: { workers?: string[]; capabilities?: string[] };
  ffmpeg?: { args: string[]; durationMs?: number | null };
  inputs?: Endpoint[];
  outputs?: Endpoint[];
  labels?: Record<string, string>;
  /** The section of the spec's own type, for types other than ffmpeg. */
  [section: string]: unknown;
}

/** A validated spec with every default filled in (what parseSpec returns). */
export interface JobSpec {
  contract: 1;
  id?: string;
  kind: JobKind;
  type: string;
  class: string;
  priority: number;
  /** Ordered worker IDs; when set, only listed workers may run the job. */
  workerPreference?: string[];
  variants?: (SpecVariant & { name: string })[];
  /** Name of the variant applied, on the spec a worker runs. */
  variant?: string;
  owner: string;
  requires: string[];
  labels: Record<string, string>;
  timeoutMs: number | null;
  stdin: boolean;
  stdout: boolean;
  inputs: Endpoint[];
  outputs: Endpoint[];
  ffmpeg?: { args: string[]; durationMs: number | null };
  /** Sections of other executor types, kept as submitted. */
  [section: string]: unknown;
}

export interface Progress {
  pct: number | null;
  outTimeMs: number | null;
  speed: number | null;
  fps: number | null;
  frame: number | null;
}

export interface JobError {
  code: string;
  message: string;
}

export interface OutputResult {
  name: string;
  uri: string;
  bytes: number | null;
  /** The output's content type, when the spec gave one (inline: outputs and flash-analysis reports). */
  contentType?: string;
  /** Small JSON result returned inline (`uri: 'inline:'` with a JSON content type, or a probe/report). */
  data?: unknown;
  /** Small non-JSON result returned inline, base64-encoded (`uri: 'inline:'`). */
  base64?: string;
}

/** The `flash-analysis` payload of a `type: 'flash-analysis'` job. Reports facts; the verdict is the consumer's. */
export interface FlashAnalysisOptions {
  /** Only "wcag-2.3.1" for now. */
  standard?: 'wcag-2.3.1';
  /** Frames per second sampled from the video, 1 to 60 (default 25). */
  sampleFps?: number;
  /** Width the frames are scaled to before measuring, 16 to 512 (default 64). */
  width?: number;
  /** Only analyse the first N seconds of the input. */
  maxSeconds?: number | null;
}

export interface JobEvent {
  jobId: string;
  seq: number;
  at: string;
  state: JobState;
  progress?: Progress;
  workerId?: string | null;
  /** On 'assigned' (and 'queued' after a re-dispatch): the spec variant chosen for the worker, null for the base spec. */
  variant?: string | null;
  exitCode?: number | null;
  error?: JobError;
  outputs?: OutputResult[];
  stderrTail?: string;
}

export interface JobSnapshot {
  id: string;
  kind: JobKind;
  type: string;
  class: string;
  owner: string;
  priority: number;
  workerPreference?: string[];
  labels: Record<string, string>;
  state: JobState;
  workerId: string | null;
  /** The spec variant the job runs as, null for the base spec. */
  variant: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  progress: Progress | null;
  exitCode: number | null;
  error: JobError | null;
  outputs: OutputResult[];
  stderrTail: string | null;
  seq: number;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export class ContractError extends Error {
  code: 'INVALID_SPEC';
  status: 422;
  errors: ValidationIssue[];
}

export class FleetError extends Error {
  constructor(code: string, message: string, opts?: { status?: number; details?: unknown });
  code: string;
  status: number;
  details?: unknown;
}

export function isFinal(state: string): boolean;
export function validateSpec(input: unknown): { ok: true; spec: JobSpec } | { ok: false; errors: ValidationIssue[] };
export function parseSpec(input: unknown): JobSpec;
export function resolvePlaceholders(args: string[], values: { input: Record<string, string>; output: Record<string, string> }): string[];
export function canonicalJson(value: unknown): string;
/** The spec to run on a worker: the first variant whose `when` fits, merged over the base (no `variants` left), or the base spec. */
export function resolveVariant(spec: JobSpec, worker?: { workerId?: string | null; capabilities?: Iterable<string> }): { spec: JobSpec; variant: string | null };
/** Capabilities a job needs beyond `requires`: `type:<type>`, plus `scheme:s3` for s3: URIs. */
export function implicitRequirements(spec: Pick<JobSpec, 'type' | 'inputs' | 'outputs'>): string[];

export interface ExecutorRuntime {
  workDir: string;
  signal: AbortSignal;
  setState(state: JobState, extra?: object): void;
  progress(progress: Progress): void;
  /** Reports the newest stderr lines while the job runs (called often; the manager throttles). */
  stderr?(tail: string): void;
  attachStdin(stdin: Writable | null): void;
  attachStdout?(stdout: import('node:stream').Readable): void;
  ffmpegPath?: string;
  fetch?: typeof fetch;
  s3?: S3Client | null;
  /**
   * Isolated executors only: when the spec has stdin: true, the file holding the job's whole stdin, set once it
   * is closed. Undefined otherwise.
   */
  stdinPath?: string;
}

export interface ExecutorResult {
  exitCode?: number;
  outputs?: OutputResult[];
  stderrTail?: string | null;
}

export type Executor = (spec: JobSpec & { id: string }, runtime: ExecutorRuntime) => Promise<ExecutorResult>;

/**
 * An executor that runs each job in a child process (see security.md, "Isolated executors").
 * `module` is a file: URL of the module whose default export lists { type, run } entries; the child imports it.
 */
export interface IsolatedExecutor {
  isolate: true;
  module: string;
  /** Used when the job spec has no timeoutMs. */
  timeoutMs?: number;
  /** V8 heap limit of the child, in MB (default 512, at least 16). */
  memoryMb?: number;
  /** Byte cap of a job's stdin when the spec has stdin: true (default 256 MiB). Over it the job fails with INPUT_TOO_LARGE. */
  maxStdinBytes?: number;
  /** The in-process function, kept for reference; the child calls its own copy. */
  run?: Executor;
}

export interface JobManagerOptions {
  /** Slots per class pool, e.g. { default: 2, stream: 1 }, 'default=2,stream=1', or 'auto' / 'auto:N' (sized from the CPU count; N cores per slot). */
  slots?: Record<string, number> | string;
  /** Job kinds this runner accepts ('batch', 'stream'; a comma list or an array). Default: both. A job of another kind is refused with 422 UNSUPPORTED_KIND. */
  kinds?: JobKind[] | string;
  workRoot?: string;
  ffmpegPath?: string;
  maxQueued?: number;
  keepFinished?: number;
  progressIntervalMs?: number;
  executors?: Record<string, Executor | IsolatedExecutor>;
  workerId?: string | null;
  /** This runner's capabilities, used to pick a spec variant. */
  capabilities?: () => Iterable<string>;
  fetch?: typeof fetch;
  /** S3 settings or a client; enables s3: URIs. */
  s3?: S3Config | S3Client | null;
  /** Keeps staged s3: and http(s): inputs between jobs, hard-linked and checked against the ETag. Least recently used are removed above maxBytes (default 20 GB). */
  cache?: { dir: string; maxBytes?: number | string } | null;
}

export interface PoolStats {
  total: number;
  used: number;
}

export class JobManager {
  constructor(opts?: JobManagerOptions);
  readonly slots: Record<string, number>;
  readonly kinds: JobKind[];
  readonly cache: InputCache | null;
  submit(spec: JobSpecInput): { created: boolean; queued?: boolean; job: JobSnapshot };
  get(id: string): JobSnapshot | null;
  list(): JobSnapshot[];
  activeIds(): string[];
  subscribe(id: string, afterSeq: number, listener: (event: JobEvent) => void): () => void;
  cancel(id: string): JobSnapshot | null;
  writeStdin(id: string, data: Buffer | string): Promise<{ bytes: number }>;
  stats(): { pools: Record<string, PoolStats>; queued: number; running: number };
  close(): Promise<void>;
}

export function normalizeSlots(slots: Record<string, number | string> | string, opts?: { kinds?: JobKind[]; cpus?: number }): Record<string, number>;
/** Parses 'batch,stream' or an array; no value means both kinds. */
export interface InputCache {
  readonly stats: { hits: number; misses: number };
  stage(opts: { key: string; validator: string; target: string; download: (path: string) => Promise<void> }): Promise<'hit' | 'miss'>;
}
export function createInputCache(opts: { dir: string; maxBytes?: number }): InputCache;
/** "500", "20MB", "50GB" (decimal units) as bytes. */
export function parseSize(value: number | string): number;
export function normalizeKinds(kinds?: JobKind[] | string): JobKind[];
/** Slot pools sized from the CPU count: batch only cores/2, stream only cores, both: default cores/2 plus stream cores/4. */
export function autoSlots(opts?: { cpus?: number; kinds?: JobKind[]; coresPerSlot?: number }): Record<string, number>;
export function runFfmpegJob(spec: JobSpec & { id: string }, runtime: ExecutorRuntime): Promise<Required<ExecutorResult>>;
export function runFfprobeJob(spec: JobSpec & { id: string }, runtime: ExecutorRuntime & { ffprobePath?: string }): Promise<Required<ExecutorResult>>;
export function runFlashAnalysisJob(spec: JobSpec & { id: string }, runtime: ExecutorRuntime & { ffprobePath?: string }): Promise<Required<ExecutorResult>>;
export function parseFlashOptions(input: unknown): Required<FlashAnalysisOptions>;
export function buildReport(luma: number[], red: number[], options: Required<FlashAnalysisOptions>): Record<string, unknown>;
export function flashesOf(series: number[], sampleFps: number): { start: number, end: number }[];
export function frameMetrics(frame: Uint8Array, pixels: number): { luma: number, red: number };
export const FLASH_STANDARD: 'wcag-2.3.1';
export const INLINE_SCHEME: 'inline:';
export const INLINE_CAPABILITY: 'result:inline';
export const INLINE_DEFAULT_MAX_BYTES: number;
export const INLINE_MAX_BYTES: number;
export function isInline(endpoint: Endpoint): boolean;
export function withoutInlinePayload<T extends { data?: unknown, base64?: string }>(output: T): Omit<T, 'data' | 'base64'>;

export class JobHandle extends EventEmitter {
  readonly id: string;
  readonly where: 'local' | 'remote';
  state: JobState;
  /** The newest stderr lines ffmpeg wrote while the job runs (null until it writes any). */
  stderrTail: string | null;
  snapshot: JobSnapshot | null;
  /** The spec variant chosen where the job runs (set by the 'assigned' event), null for the base spec. Read it before parsing stdout. */
  variant: string | null;
  /** Resolves with the final snapshot whatever the outcome; check `state`. */
  readonly done: Promise<JobSnapshot>;
  cancel(): Promise<unknown>;
  write(data: Buffer | string): Promise<{ bytes: number }>;
  /** Closes ffmpeg's stdin (EOF) after the last write. */
  endStdin(): Promise<{ closed: boolean }>;
  /** ffmpeg's stdout as a Readable (the job must have been submitted with `stdout: true`). */
  stdout(): Promise<import('node:stream').Readable>;
  on(event: 'event', listener: (event: JobEvent) => void): this;
  on(event: 'state', listener: (state: JobState, event: JobEvent) => void): this;
  on(event: 'progress', listener: (progress: Progress, event: JobEvent) => void): this;
  on(event: 'stderr', listener: (stderrTail: string, event: JobEvent) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;
}

export interface FleetOptions {
  /**
   * A worker or an orchestrator, or an ordered list (primary first). A job goes to the first that answers;
   * a job already submitted stays where it is. Without it every job runs on this machine.
   */
  url?: string | string[];
  /** A static bearer token. */
  token?: string;
  /** With `clientSecret`: log in at the orchestrator (POST /v1/auth/token) and refresh the token before it expires. */
  clientId?: string;
  clientSecret?: string;
  /** With `clientId`/`clientSecret`: get tokens from this OAuth2 token endpoint (an external issuer) instead of the orchestrator's own. */
  tokenUrl?: string;
  /** Resource indicator (RFC 8707) sent with the token request, for issuers that bind tokens to an audience. */
  tokenResource?: string;
  /** Narrow the token to some of the app's scopes, e.g. 'jobs'. */
  scope?: string;
  /** 'local' (default) runs a job here when the remote cannot be reached or answers 502/503. */
  fallback?: 'local' | 'none';
  /** Options for the local runner. */
  local?: JobManagerOptions;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface Fleet {
  readonly mode: 'local' | 'remote';
  submit(spec: JobSpecInput): Promise<JobHandle>;
  capabilities(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export function createFleet(opts?: FleetOptions): Fleet;

export function createProgressParser(
  onBlock: (progress: Progress & { end: boolean }) => void,
  opts?: { durationMs?: number | null },
): (chunk: string | Buffer) => void;

export function detectCapabilities(ffmpegPath?: string): Promise<string[]>;
export function satisfies(capabilities: Iterable<string>, requires: string[]): boolean;

export interface Probe {
  host: string;
  port: number;
  alias: string | null;
  /** `net:<host>:<port>`, plus `net:<alias>` or, for a host name without an alias, `net:<host>`. */
  capabilities: string[];
}
/** Parses `[alias=]host:port[,...]`; throws on a malformed entry. */
export function parseProbes(input: string | string[] | undefined): Probe[];
export function canConnect(host: string, port: number, timeoutMs?: number): Promise<boolean>;
/** The `net:` capabilities of the probes that connect right now. */
export function probeCapabilities(
  probes: Probe[],
  opts?: { timeoutMs?: number; connect?: (host: string, port: number, timeoutMs: number) => Promise<boolean> },
): Promise<string[]>;

export function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (msg: { id: string | null; event: string; data: string }) => void,
): Promise<void>;

export function followJobEvents(opts: {
  url: string;
  headers?: Record<string, string>;
  onEvent: (event: JobEvent) => void;
  signal?: AbortSignal;
  maxRetries?: number;
  retryDelayMs?: number;
  fetch?: typeof fetch;
}): Promise<JobEvent>;

export class JobRecord {
  constructor(spec: JobSpec & { id: string });
  /** Rebuilds a record from saved fields (state, history, order, ...). */
  static restore(spec: JobSpec & { id: string }, saved: Record<string, unknown>): JobRecord;
  readonly id: string;
  readonly final: boolean;
  state: JobState;
  push(fields: Partial<JobEvent>): JobEvent | null;
  subscribe(afterSeq: number, listener: (event: JobEvent) => void): () => void;
  snapshot(): JobSnapshot;
}

export function byPriority(a: JobRecord, b: JobRecord): number;
export function pruneFinished(jobs: Map<string, JobRecord>, keep: number): void;

export type Scope = 'jobs' | 'metrics' | 'admin' | 'worker' | 'dispatch' | 'tunnel';
export const SCOPES: readonly Scope[];
/** Hashes a client secret for the clients file (`scrypt$...`). */
export function hashSecret(secret: string): Promise<string>;
export function verifySecret(secret: string, stored: string | undefined): Promise<boolean>;
/** A random client secret. */
export function generateSecret(): string;
/** Gets tokens from an orchestrator and refreshes them before they expire. */
export function createTokenProvider(opts: {
  /** The orchestrator; its /v1/auth/token is used unless `tokenUrl` is given. */
  url?: string;
  /** Any OAuth2 token endpoint (client credentials grant). */
  tokenUrl?: string;
  /** Resource indicator (RFC 8707). */
  resource?: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): { get(opts?: { refresh?: boolean }): Promise<string> };

export interface S3Config {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Defaults to us-east-1. */
  region?: string;
  /** For S3-compatible stores, e.g. http://minio:9000. Defaults to AWS for the region. */
  endpoint?: string;
  /** Bucket in the path rather than the host name; defaults to true when `endpoint` is set. */
  pathStyle?: boolean;
  fetch?: typeof fetch;
  /** Multipart part size in bytes (16 MiB by default; S3 needs at least 5 MiB). */
  partSize?: number;
}

export interface S3Client {
  getFile(bucket: string, key: string, path: string, opts?: { signal?: AbortSignal }): Promise<void>;
  head(bucket: string, key: string, opts?: { signal?: AbortSignal }): Promise<{ size: number; etag: string | null }>;
  putFile(bucket: string, key: string, path: string, opts?: { contentType?: string; signal?: AbortSignal; forceMultipart?: boolean }): Promise<number>;
  putDirectory(bucket: string, prefix: string, dir: string, opts?: { signal?: AbortSignal }): Promise<number>;
  deleteObject(bucket: string, key: string, opts?: { signal?: AbortSignal }): Promise<void>;
  createBucket(bucket: string, opts?: { signal?: AbortSignal }): Promise<void>;
}

export function createS3Client(config: S3Config): S3Client;
/** Reads AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION, FFFLEET_S3_ENDPOINT, FFFLEET_S3_PATH_STYLE. */
export function s3ConfigFromEnv(env?: Record<string, string | undefined>): S3Config | null;
export function parseS3Uri(uri: string): { bucket: string; key: string };
export function contentTypeFor(name: string): string;
export function signV4(
  req: { method: string; url: URL; headers: Record<string, string>; payloadHash: string },
  creds: { accessKeyId: string; secretAccessKey: string; region: string },
  service?: string,
): string;
