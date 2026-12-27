# fffleet-worker

## 2.14.0

### Patch Changes

- fffleet@2.14.0

## 2.13.0

### Patch Changes

- fffleet@2.13.0

## 2.12.0

### Patch Changes

- Updated dependencies [adddbcd]
  - fffleet@2.12.0

## 2.11.0

### Minor Changes

- 2cfb221: Worker tunnels, part 6: a pool can set `tunnel: true`. Its instances enrol with their join secret instead of the shared enrol token, so no key or token is put in cloud-init, and the enrolment is revoked when the instance is removed. Revoked tunnel ports are released after 10 minutes so autoscaled churn does not exhaust the tunnel port range. The worker image now includes `openssh-client`.
- 60ea465: New package `fffleet-executors` (P11): isolated `image` executor (sharp: resize and convert to WebP, PNG, JPEG or AVIF, one output per operation, metadata and dominant colour analysis) and `pdf` executor (poppler: page count and page render to PNG). Load with `FFFLEET_EXECUTORS=fffleet-executors`.
- f382978: Isolated executors (P10): an executor marked `isolate: true` runs each job in a child process. A crash or out-of-memory error fails only that job (`EXECUTOR_CRASHED`, `EXECUTOR_OUT_OF_MEMORY`), and cancel or timeout kill the child. `FFFLEET_EXECUTORS` modules can set `isolate: true`, `memoryMb` and `timeoutMs`.
- a1e1e17: Failover lists. `createFleet({ url })` and `FFFLEET_ORCHESTRATOR_URL` accept an ordered list of orchestrators (primary first). A job goes to the first that answers. A worker registers with one orchestrator at a time, moves to the next after `FFFLEET_FAILOVER_AFTER` missed heartbeats (default 3), and goes back to the primary once it has answered for `FFFLEET_RETURN_AFTER_MS` (default 60000). Tunnel enrolment still uses the first URL only.
- 2f9ac1e: Media worker image (P12): `docker/worker.Dockerfile` has two build targets. `lean` (the default, `fffleet-worker`) is unchanged. `media` (`fffleet-worker-media`) adds `fffleet-executors` with sharp and poppler-utils, and sets `FFFLEET_EXECUTORS=fffleet-executors`. Both are published on release. CI smoke-tests the media image with a real image job, and checks that the lean image has no sharp.
- cf117f5: Worker tunnels, part 3: a worker behind NAT can enrol itself with `FFFLEET_TUNNEL=auto`, `FFFLEET_ENROLL_TOKEN` and `FFFLEET_STATE_DIR`. It generates an ed25519 key with `ssh-keygen`, keeps its secret and key in the state directory, holds an `ssh -R` reverse tunnel open (restarted with backoff) and rotates its key at half the key's lifetime. The worker accepts its own secret as its token and registers with it. The tunnel command is run as an argument list, and every value from the orchestrator is validated before use.

### Patch Changes

- 3414f2c: `fffleet-orchestrator backup <dir>` and `restore <dir>` save and restore the state file (jobs and tunnel enrolments) and the clients file. The signing key is included only with `--with-signing-key`. Restore checks checksums and integrity first and needs `--force` to replace files. See docs/operations.md.
- fbef5fe: `fffleet-orchestrator tunnels list`, `tunnels revoke <id>` and `tunnels enroll-token` manage worker tunnels against a running orchestrator over its admin API.
- f68c30d: Add the tunnel enrolment store to the orchestrator (per-worker secrets, SSH keys with expiry and grace, one port per worker, revocation). Nothing is exposed over HTTP yet; the enrolment endpoints follow.
- 91168ef: Worker tunnel fixes from review:

  - The enrolment token can no longer take over an existing worker id, re-enrol a revoked one, or enrol an id that is in use. A revoked id stays blocked until an operator runs `fffleet-orchestrator tunnels forget <id>` (after the 10-minute port hold). A key cannot be enrolled for two workers.
  - The sshd helpers get a static `FFFLEET_TUNNEL_TOKEN` with the `tunnel` scope only, accepted on the two helper endpoints only. Without it, open mode no longer serves the helper data.
  - The sshd kit disables stream-local, local and tun forwarding, and the reaper matches sshd session names and owners exactly.
  - The worker clamps its key rotation timer for long key lifetimes, explains a 401 on registration, and warns about plain http to a public host.

- Updated dependencies [60ea465]
- Updated dependencies [f382978]
- Updated dependencies [a1e1e17]
- Updated dependencies [3414f2c]
- Updated dependencies [fbef5fe]
- Updated dependencies [5756364]
- Updated dependencies [2280ee5]
- Updated dependencies [f68c30d]
- Updated dependencies [2f9ac1e]
  - fffleet@2.11.0

## 2.10.0

### Minor Changes

- d24ca9e: Accept service tokens from an external OIDC issuer, opt-in with `FFFLEET_OIDC_*`. The orchestrator and workers verify RS256 (and EdDSA) tokens from a JWK Set URL, check issuer and audience, and map the issuer's scopes (`fleet:submit`, `fleet:work`, `fleet:dispatch`, `fleet:admin`, `fleet:metrics`) to fffleet scopes. New scopes `worker` (register and heartbeat only) and `dispatch` (the orchestrator calling workers) split what the shared worker token did. Workers can register with their own issuer client, and the orchestrator calls them with a dispatch token it mints itself. `createTokenProvider` and `createFleet` take `tokenUrl` and a `resource` indicator. Nothing changes without the new settings; the static token, the clients file and `FFFLEET_WORKER_TOKEN` keep working. Autoscaled workers keep their join secrets, and `autoscale.joinSecret` is required when an issuer is configured.

### Patch Changes

- Updated dependencies [d24ca9e]
  - fffleet@2.10.0

## 2.9.0

### Minor Changes

- be06a3c: Batch outputs can return their result inline (`uri: 'inline:'`, capped by `maxBytes`, at most 8 MiB, over-size fails the job with `OUTPUT_TOO_LARGE`), the job snapshot carries it, and the orchestrator's state file keeps the summary but not the payload. Adds the built-in `flash-analysis` job type, which reports WCAG 2.3.1 flash facts for a video as an inline report. Job lists no longer include inline payloads.

### Patch Changes

- Updated dependencies [be06a3c]
  - fffleet@2.9.0

## 2.8.0

### Minor Changes

- ba67aa6: Job spec `variants`: one job can carry where-dependent versions of its `ffmpeg`, `inputs`, `outputs`, type section and `labels`, chosen by worker ID or capabilities after placement. The orchestrator (or a worker that gets the spec directly) applies the first fitting variant and reports it as `variant` on the job, its events and `job.variant` in the client. Additive to contract v1.

### Patch Changes

- Updated dependencies [ba67aa6]
  - fffleet@2.8.0

## 2.7.0

### Patch Changes

- Updated dependencies [755092e]
  - fffleet@2.7.0

## 2.6.0

### Patch Changes

- Updated dependencies [de7c524]
  - fffleet@2.6.0

## 2.5.1

### Patch Changes

- fffleet@2.5.1

## 2.5.0

### Patch Changes

- fffleet@2.5.0

## 2.4.0

### Minor Changes

- f6a6602: Add a built-in `download` executor (yt-dlp) to `fffleet-worker`, exported as `fffleet-worker/executors/download`, and a `ghcr.io/jsilvanus/fffleet-worker-ytdlp` image that has it enabled. The job takes `spec.download = { url, format?, extraArgs? }`, an optional `cookies` input (Netscape cookies.txt, copied into the work dir) and writes a `video` output (and `cookies-out` when yt-dlp changed the cookies). Cookie contents never reach logs or errors.

### Patch Changes

- Updated dependencies [f6a6602]
  - fffleet@2.4.0

## 2.3.1

### Patch Changes

- 8a7827f: Review fixes and documentation.

  - The client reports a proxy's non-JSON error page by its HTTP status instead of failing with a JSON parse error; a 401 no longer looks like an unreachable fleet.
  - The orchestrator rejects worker registrations whose `url` is not an http(s) URL (one bad registration used to break `/v1/sd/prometheus` for everyone), and releases the response of accepted dispatches.
  - `{{inputdir:name}}` on an input without a directory (a live URL) now fails the job with `INVALID_SPEC` instead of `INTERNAL`.
  - `add-client` writes the clients file atomically.
  - The orchestrator warns when authentication is on but `FFFLEET_WORKER_TOKEN` is not set (worker registration is then open), and the worker warns when it is open on a non-loopback address.
  - New docs: architecture, install and use, integration guide, security.

- Updated dependencies [8a7827f]
  - fffleet@2.3.1

## 2.3.0

### Minor Changes

- 281ef8c: Reachability probes. A worker started with `FFFLEET_PROBE=[alias=]host:port,...` tries a TCP connect to each host at start and every `FFFLEET_PROBE_INTERVAL_MS` (30 s) and advertises `net:<host>:<port>` (plus `net:<alias>`, or `net:<host>` for a host name) only while it connects. A job with `requires: ['net:mediamtx']` therefore runs only on workers that can reach that host, and a worker that loses it stops getting such jobs. New exports `parseProbes`, `probeCapabilities` and `canConnect`.

### Patch Changes

- Updated dependencies [281ef8c]
  - fffleet@2.3.0

## 2.2.0

### Minor Changes

- a07c011: Built-in `ffprobe` job type: probes one `file:`, `http(s):` or `s3:` input and returns ffprobe's JSON inline in the job result (`outputs[].data`, `uri: 'inline:'`). Workers advertise `type:ffprobe` when ffprobe is installed. `OutputResult` gained an optional `data` field.

### Patch Changes

- Updated dependencies [a07c011]
  - fffleet@2.2.0

## 2.1.1

### Patch Changes

- Updated dependencies [4188305]
  - fffleet@2.1.1

## 2.1.0

### Patch Changes

- Updated dependencies [195a913]
- Updated dependencies [6a98a72]
- Updated dependencies [6a98a72]
  - fffleet@2.1.0

## 2.0.0

### Minor Changes

- 6743a03: `fffleet-worker` loads extra job types from modules listed in `FFFLEET_EXECUTORS`, so jobs that are not ffmpeg (a poller, an analyser) can run on the fleet and be routed by `type:<type>`.
- 68b25ac: Stream jobs can hand ffmpeg's stdout to the submitter (`stdout: true`, `job.stdout()`, `GET /v1/jobs/:id/stdout`, relayed by the orchestrator), for raw audio or video that a consumer processes as it arrives. `job.endStdin()` (`POST /v1/jobs/:id/stdin/close`) sends EOF to a job's stdin.

### Patch Changes

- Updated dependencies [6743a03]
- Updated dependencies [68b25ac]
  - fffleet@2.0.0

## 1.0.0

### Minor Changes

- 560a91f: Autoscaling. The orchestrator reads a YAML (or JSON) config of pools and starts workers when jobs wait, as child processes, Docker containers or Hetzner Cloud servers, and removes them when idle (Hetzner servers near the end of their paid hour). Workers get their own join secrets, and a restarted orchestrator adopts the servers it finds by label. New `GET /v1/pools` and `fffleet_autoscaler_*` metrics.

  Workers can take `slots: auto` (sized from the CPU count; `auto:N` for N cores per slot) and a `kinds` setting (`batch`, `stream`, or both). The orchestrator routes each job to a worker of its kind, and a worker refuses other kinds with 422 `UNSUPPORTED_KIND`.

- 1d3f31c: `{{inputdir:name}}` placeholder: the directory a staged input sits in (each input now has its own), for options such as `ass=…:fontsdir=`. Workers can keep staged `s3://` and `http(s)://` inputs between jobs with `FFFLEET_CACHE_DIR` and `FFFLEET_CACHE_MAX_SIZE`: later jobs hard-link the cached file after checking its ETag, and the least recently used files are removed above the limit.
- 2c95dc2: Apps log in to the orchestrator with their own client id and secret (`POST /v1/auth/token`, OAuth2 client credentials) and get short-lived signed tokens with `jobs`, `metrics` or `admin` scope. An app sees and cancels only its own jobs. `createFleet` takes `clientId` and `clientSecret` and refreshes the token itself; `fffleet-orchestrator add-client` creates apps. Workers accept the same tokens. The orchestrator and workers serve Prometheus metrics at `/metrics`, and the orchestrator lists its workers for Prometheus HTTP service discovery.
- d64c321: S3 storage: batch jobs can read inputs from and write outputs to `s3://bucket/key` URIs, including folder outputs (`s3://bucket/prefix/`) for multi-file results such as HLS. Workers with S3 credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `FFFLEET_S3_ENDPOINT`) report `scheme:s3`, and the orchestrator routes S3 jobs only to them. Large files are uploaded in parts. No new dependencies.

### Patch Changes

- Updated dependencies [560a91f]
- Updated dependencies [1d3f31c]
- Updated dependencies [2c95dc2]
- Updated dependencies [d64c321]
  - fffleet@1.0.0

## 0.1.0

### Minor Changes

- 3132e01: First release: job contract v1, the client with local fallback, the worker daemon and the orchestrator.

### Patch Changes

- Updated dependencies [3132e01]
  - fffleet@0.1.0
