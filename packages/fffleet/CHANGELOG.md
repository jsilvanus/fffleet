# fffleet

## 2.14.0

## 2.13.0

## 2.12.0

### Minor Changes

- adddbcd: Isolated executors and the media executors are tighter. An isolated child now gets a reduced environment (no worker tokens or cloud keys), stops when its worker disconnects, and uses the job's own timeout when the job sets one. Inputs have a 256 MiB size limit, and an output's `maxBytes` is capped. A PDF page that would render too many pixels is refused with the largest dpi that fits. The security notes now cover the tunnel worker state directory and the child's environment.

  New in isolated executors: a job with `stdin: true` can send its bytes through the job API. The child gets them as a file (`rt.stdinPath`), after stdin is closed, and the descriptor's `maxStdinBytes` caps them. The image executor reads a stdin job with no named input, and an image job may be analysis only (no `operations`). A resize can set a `background` colour for `contain` letterboxing.

## 2.11.0

### Minor Changes

- 60ea465: New package `fffleet-executors` (P11): isolated `image` executor (sharp: resize and convert to WebP, PNG, JPEG or AVIF, one output per operation, metadata and dominant colour analysis) and `pdf` executor (poppler: page count and page render to PNG). Load with `FFFLEET_EXECUTORS=fffleet-executors`.
- f382978: Isolated executors (P10): an executor marked `isolate: true` runs each job in a child process. A crash or out-of-memory error fails only that job (`EXECUTOR_CRASHED`, `EXECUTOR_OUT_OF_MEMORY`), and cancel or timeout kill the child. `FFFLEET_EXECUTORS` modules can set `isolate: true`, `memoryMb` and `timeoutMs`.
- a1e1e17: Failover lists. `createFleet({ url })` and `FFFLEET_ORCHESTRATOR_URL` accept an ordered list of orchestrators (primary first). A job goes to the first that answers. A worker registers with one orchestrator at a time, moves to the next after `FFFLEET_FAILOVER_AFTER` missed heartbeats (default 3), and goes back to the primary once it has answered for `FFFLEET_RETURN_AFTER_MS` (default 60000). Tunnel enrolment still uses the first URL only.
- 2280ee5: Worker tunnels, part 2: `POST /v1/workers/enroll` and `POST /v1/workers/:id/rotate-key` let a worker behind NAT enrol with a shared enrol token and get its own secret, port and SSH key parameters. Tunnel workers register with their own secret and are called at the URL the orchestrator assigned. New `admin` endpoints list and revoke tunnel enrolments; new `tunnel` scope for the sshd helper endpoints. The `fffleet` package adds the `tunnel` scope to its types.
- 2f9ac1e: Media worker image (P12): `docker/worker.Dockerfile` has two build targets. `lean` (the default, `fffleet-worker`) is unchanged. `media` (`fffleet-worker-media`) adds `fffleet-executors` with sharp and poppler-utils, and sets `FFFLEET_EXECUTORS=fffleet-executors`. Both are published on release. CI smoke-tests the media image with a real image job, and checks that the lean image has no sharp.

### Patch Changes

- 3414f2c: `fffleet-orchestrator backup <dir>` and `restore <dir>` save and restore the state file (jobs and tunnel enrolments) and the clients file. The signing key is included only with `--with-signing-key`. Restore checks checksums and integrity first and needs `--force` to replace files. See docs/operations.md.
- fbef5fe: `fffleet-orchestrator tunnels list`, `tunnels revoke <id>` and `tunnels enroll-token` manage worker tunnels against a running orchestrator over its admin API.
- 5756364: Document worker tunnels: operations (setup, rotation, revocation, recovery), security threat notes, architecture diagram and an upgrade note. Describes the design; the tunnel endpoints and worker client are not in this release yet.
- f68c30d: Add the tunnel enrolment store to the orchestrator (per-worker secrets, SSH keys with expiry and grace, one port per worker, revocation). Nothing is exposed over HTTP yet; the enrolment endpoints follow.

## 2.10.0

### Minor Changes

- d24ca9e: Accept service tokens from an external OIDC issuer, opt-in with `FFFLEET_OIDC_*`. The orchestrator and workers verify RS256 (and EdDSA) tokens from a JWK Set URL, check issuer and audience, and map the issuer's scopes (`fleet:submit`, `fleet:work`, `fleet:dispatch`, `fleet:admin`, `fleet:metrics`) to fffleet scopes. New scopes `worker` (register and heartbeat only) and `dispatch` (the orchestrator calling workers) split what the shared worker token did. Workers can register with their own issuer client, and the orchestrator calls them with a dispatch token it mints itself. `createTokenProvider` and `createFleet` take `tokenUrl` and a `resource` indicator. Nothing changes without the new settings; the static token, the clients file and `FFFLEET_WORKER_TOKEN` keep working. Autoscaled workers keep their join secrets, and `autoscale.joinSecret` is required when an issuer is configured.

## 2.9.0

### Minor Changes

- be06a3c: Batch outputs can return their result inline (`uri: 'inline:'`, capped by `maxBytes`, at most 8 MiB, over-size fails the job with `OUTPUT_TOO_LARGE`), the job snapshot carries it, and the orchestrator's state file keeps the summary but not the payload. Adds the built-in `flash-analysis` job type, which reports WCAG 2.3.1 flash facts for a video as an inline report. Job lists no longer include inline payloads.

## 2.8.0

### Minor Changes

- ba67aa6: Job spec `variants`: one job can carry where-dependent versions of its `ffmpeg`, `inputs`, `outputs`, type section and `labels`, chosen by worker ID or capabilities after placement. The orchestrator (or a worker that gets the spec directly) applies the first fitting variant and reports it as `variant` on the job, its events and `job.variant` in the client. Additive to contract v1.

## 2.7.0

### Patch Changes

- 755092e: Add ordered worker preferences to job specs so the orchestrator can choose the highest-ranked eligible worker and immediately fall through to the next available preferred worker.

## 2.6.0

### Minor Changes

- de7c524: Job specs accept `redact: string[]`: each listed secret value is replaced by `***` in stderr tails and job events. Optional and additive, so contract v1 is unchanged.

## 2.5.1

## 2.5.0

## 2.4.0

### Minor Changes

- f6a6602: Add a built-in `download` executor (yt-dlp) to `fffleet-worker`, exported as `fffleet-worker/executors/download`, and a `ghcr.io/jsilvanus/fffleet-worker-ytdlp` image that has it enabled. The job takes `spec.download = { url, format?, extraArgs? }`, an optional `cookies` input (Netscape cookies.txt, copied into the work dir) and writes a `video` output (and `cookies-out` when yt-dlp changed the cookies). Cookie contents never reach logs or errors.

## 2.3.1

### Patch Changes

- 8a7827f: Review fixes and documentation.

  - The client reports a proxy's non-JSON error page by its HTTP status instead of failing with a JSON parse error; a 401 no longer looks like an unreachable fleet.
  - The orchestrator rejects worker registrations whose `url` is not an http(s) URL (one bad registration used to break `/v1/sd/prometheus` for everyone), and releases the response of accepted dispatches.
  - `{{inputdir:name}}` on an input without a directory (a live URL) now fails the job with `INVALID_SPEC` instead of `INTERNAL`.
  - `add-client` writes the clients file atomically.
  - The orchestrator warns when authentication is on but `FFFLEET_WORKER_TOKEN` is not set (worker registration is then open), and the worker warns when it is open on a non-loopback address.
  - New docs: architecture, install and use, integration guide, security.

## 2.3.0

### Minor Changes

- 281ef8c: Reachability probes. A worker started with `FFFLEET_PROBE=[alias=]host:port,...` tries a TCP connect to each host at start and every `FFFLEET_PROBE_INTERVAL_MS` (30 s) and advertises `net:<host>:<port>` (plus `net:<alias>`, or `net:<host>` for a host name) only while it connects. A job with `requires: ['net:mediamtx']` therefore runs only on workers that can reach that host, and a worker that loses it stops getting such jobs. New exports `parseProbes`, `probeCapabilities` and `canConnect`.

## 2.2.0

### Minor Changes

- a07c011: Built-in `ffprobe` job type: probes one `file:`, `http(s):` or `s3:` input and returns ffprobe's JSON inline in the job result (`outputs[].data`, `uri: 'inline:'`). Workers advertise `type:ffprobe` when ffprobe is installed. `OutputResult` gained an optional `data` field.

## 2.1.1

### Patch Changes

- 4188305: Type fix: `parseSpec()` and the other places that return a `JobSpec` now have `kind`, `type`, `class` and the other filled-in fields typed properly (they came out as `unknown`). CI now compiles a small consumer against the declarations and checks they list every runtime export.

## 2.1.0

### Minor Changes

- 195a913: The orchestrator can keep its jobs across restarts: set `FFFLEET_STATE_FILE` (or `stateFile`) to a SQLite file (needs Node 22.13 or later; without it nothing changes). Queued jobs go back in the queue in their old order, running batch jobs are picked up again when their worker reports them (or fail with `ORCHESTRATOR_RESTARTED` after `FFFLEET_ADOPT_GRACE_MS`), stream jobs fail with the same code, and finished jobs stay available for status and idempotency. `createOrchestrator` also takes a `store` of your own. New `JobRecord.restore()` in `fffleet`.
- 6a98a72: Running jobs report the newest stderr lines while they run: `job.on('stderr', ...)`, `job.stderrTail` and `stderrTail` in the snapshot of a running job, relayed by the orchestrator, so a stream job that never exits can still be diagnosed. Executors can feed it with `runtime.stderr(tail)`.

  `fffleet-orchestrator` no longer declares `fffleet-worker` as an optional peer dependency: it made Changesets turn every minor release into a major one (1.x went to 2.0.0 that way). The `process` autoscaling provider still needs `npm install fffleet-worker` or a `command`. New docs: `docs/operations.md` and `docs/upgrading.md`.

### Patch Changes

- 6a98a72: Windows: cancelling a job ends ffmpeg's whole process tree (`taskkill /T /F`). With ffmpeg started through a launcher shim (Chocolatey, Scoop) the old kill stopped only the shim, ffmpeg kept running with its pipes open, and the job never ended.

## 2.0.0

### Minor Changes

- 68b25ac: Stream jobs can hand ffmpeg's stdout to the submitter (`stdout: true`, `job.stdout()`, `GET /v1/jobs/:id/stdout`, relayed by the orchestrator), for raw audio or video that a consumer processes as it arrives. `job.endStdin()` (`POST /v1/jobs/:id/stdin/close`) sends EOF to a job's stdin.

### Patch Changes

- 6743a03: `fffleet-worker` loads extra job types from modules listed in `FFFLEET_EXECUTORS`, so jobs that are not ffmpeg (a poller, an analyser) can run on the fleet and be routed by `type:<type>`.

## 1.0.0

### Minor Changes

- 560a91f: Autoscaling. The orchestrator reads a YAML (or JSON) config of pools and starts workers when jobs wait, as child processes, Docker containers or Hetzner Cloud servers, and removes them when idle (Hetzner servers near the end of their paid hour). Workers get their own join secrets, and a restarted orchestrator adopts the servers it finds by label. New `GET /v1/pools` and `fffleet_autoscaler_*` metrics.

  Workers can take `slots: auto` (sized from the CPU count; `auto:N` for N cores per slot) and a `kinds` setting (`batch`, `stream`, or both). The orchestrator routes each job to a worker of its kind, and a worker refuses other kinds with 422 `UNSUPPORTED_KIND`.

- 1d3f31c: `{{inputdir:name}}` placeholder: the directory a staged input sits in (each input now has its own), for options such as `ass=…:fontsdir=`. Workers can keep staged `s3://` and `http(s)://` inputs between jobs with `FFFLEET_CACHE_DIR` and `FFFLEET_CACHE_MAX_SIZE`: later jobs hard-link the cached file after checking its ETag, and the least recently used files are removed above the limit.
- 2c95dc2: Apps log in to the orchestrator with their own client id and secret (`POST /v1/auth/token`, OAuth2 client credentials) and get short-lived signed tokens with `jobs`, `metrics` or `admin` scope. An app sees and cancels only its own jobs. `createFleet` takes `clientId` and `clientSecret` and refreshes the token itself; `fffleet-orchestrator add-client` creates apps. Workers accept the same tokens. The orchestrator and workers serve Prometheus metrics at `/metrics`, and the orchestrator lists its workers for Prometheus HTTP service discovery.
- d64c321: S3 storage: batch jobs can read inputs from and write outputs to `s3://bucket/key` URIs, including folder outputs (`s3://bucket/prefix/`) for multi-file results such as HLS. Workers with S3 credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `FFFLEET_S3_ENDPOINT`) report `scheme:s3`, and the orchestrator routes S3 jobs only to them. Large files are uploaded in parts. No new dependencies.

## 0.1.0

### Minor Changes

- 3132e01: First release: job contract v1, the client with local fallback, the worker daemon and the orchestrator.
