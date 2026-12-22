# fffleet-orchestrator

## 2.14.0

### Minor Changes

- 8057d80: Peer federation: an orchestrator relays a job it cannot place now to a peer orchestrator with free slots, once, and mirrors the peer's state. Off unless `FFFLEET_PEER_ID` is set. Peers come from `FFFLEET_PEERS` or a service catalogue.
- 3ee5f77: Peer calls authenticate with Tunnus client-credentials tokens, minted per peer audience (scope `fleet:submit`). Configure with `FFFLEET_PEER_TOKEN_URL`, `FFFLEET_PEER_CLIENT_ID` and `FFFLEET_PEER_CLIENT_SECRET`.

### Patch Changes

- fffleet@2.14.0

## 2.13.0

### Minor Changes

- a48d9ae: Dashboard login through a generic OpenID Connect issuer (authorization code + PKCE, group-to-scope mapping), and optional self-registration in a service discovery catalogue. Both are off unless configured with `FFFLEET_LOGIN_OIDC_*` and `FFFLEET_DISCOVERY_*`.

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
- 3414f2c: `fffleet-orchestrator backup <dir>` and `restore <dir>` save and restore the state file (jobs and tunnel enrolments) and the clients file. The signing key is included only with `--with-signing-key`. Restore checks checksums and integrity first and needs `--force` to replace files. See docs/operations.md.
- fbef5fe: `fffleet-orchestrator tunnels list`, `tunnels revoke <id>` and `tunnels enroll-token` manage worker tunnels against a running orchestrator over its admin API.
- 2280ee5: Worker tunnels, part 2: `POST /v1/workers/enroll` and `POST /v1/workers/:id/rotate-key` let a worker behind NAT enrol with a shared enrol token and get its own secret, port and SSH key parameters. Tunnel workers register with their own secret and are called at the URL the orchestrator assigned. New `admin` endpoints list and revoke tunnel enrolments; new `tunnel` scope for the sshd helper endpoints. The `fffleet` package adds the `tunnel` scope to its types.
- 310f414: Metrics of tunnel workers are reachable through the orchestrator: `GET /v1/workers/<id>/metrics` (`metrics` scope), and the Prometheus service-discovery list points tunnel workers at it. Other workers are unchanged.
- c0a1317: The orchestrator dashboard (`/ui/`) has a Worker tunnels table: the enrolled tunnel workers with their port, connection status, key expiry and fingerprint, and a two-click Revoke button for each live enrolment.
- 2f9ac1e: Media worker image (P12): `docker/worker.Dockerfile` has two build targets. `lean` (the default, `fffleet-worker`) is unchanged. `media` (`fffleet-worker-media`) adds `fffleet-executors` with sharp and poppler-utils, and sets `FFFLEET_EXECUTORS=fffleet-executors`. Both are published on release. CI smoke-tests the media image with a real image job, and checks that the lean image has no sharp.

### Patch Changes

- 1d89325: The dashboard works behind a reverse proxy that serves the orchestrator under a path prefix. Its API calls and its `/ui` redirect are relative, so no setting is needed.
- 0e7a89d: The published package now includes the dashboard (`ui/`), so `/ui/` works after `npm install`.
- f68c30d: Add the tunnel enrolment store to the orchestrator (per-worker secrets, SSH keys with expiry and grace, one port per worker, revocation). Nothing is exposed over HTTP yet; the enrolment endpoints follow.
- 91168ef: Worker tunnel fixes from review:

  - The enrolment token can no longer take over an existing worker id, re-enrol a revoked one, or enrol an id that is in use. A revoked id stays blocked until an operator runs `fffleet-orchestrator tunnels forget <id>` (after the 10-minute port hold). A key cannot be enrolled for two workers.
  - The sshd helpers get a static `FFFLEET_TUNNEL_TOKEN` with the `tunnel` scope only, accepted on the two helper endpoints only. Without it, open mode no longer serves the helper data.
  - The sshd kit disables stream-local, local and tun forwarding, and the reaper matches sshd session names and owners exactly.
  - The worker clamps its key rotation timer for long key lifetimes, explains a 401 on registration, and warns about plain http to a public host.

- 66e0993: Add `deploy/tunnel/`: the sshd-side kit for worker tunnels (an `fftunnel` `Match` drop-in, a fail-closed `AuthorizedKeysCommand` helper, a revocation reaper, a systemd unit, an end-to-end check script and a README). Nothing in the packages changes. Unverified until run on a real host.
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

### Minor Changes

- bbd4a17: Add `placement` rules to the config file: an ordered worker preference per job type, kind, class or required capability, with an optional `others` fallback. The config may now have no pools. Adds a systemd unit and docs for running the orchestrator on a Raspberry Pi.

### Patch Changes

- 755092e: Add ordered worker preferences to job specs so the orchestrator can choose the highest-ranked eligible worker and immediately fall through to the next available preferred worker.
- Updated dependencies [755092e]
  - fffleet@2.7.0

## 2.6.0

### Patch Changes

- Updated dependencies [de7c524]
  - fffleet@2.6.0

## 2.5.1

### Patch Changes

- 6c3680c: The orchestrator Docker image now includes the dashboard files, so `/ui/` is served from the image (it was missing from 2.5.0).
  - fffleet@2.5.1

## 2.5.0

### Minor Changes

- 300f3a2: Add a small dashboard at `/ui/`: log in with a client, then see nodes, workers, worker kinds and running jobs, refreshed every second. Turn it off with `ui: false`.

### Patch Changes

- 33539fc: Fix the dashboard login form: it threw "Cannot read properties of null (reading 'reset')" after a successful login, so the dashboard did not open.
  - fffleet@2.5.0

## 2.4.0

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

### Minor Changes

- 195a913: The orchestrator can keep its jobs across restarts: set `FFFLEET_STATE_FILE` (or `stateFile`) to a SQLite file (needs Node 22.13 or later; without it nothing changes). Queued jobs go back in the queue in their old order, running batch jobs are picked up again when their worker reports them (or fail with `ORCHESTRATOR_RESTARTED` after `FFFLEET_ADOPT_GRACE_MS`), stream jobs fail with the same code, and finished jobs stay available for status and idempotency. `createOrchestrator` also takes a `store` of your own. New `JobRecord.restore()` in `fffleet`.
- 6a98a72: Running jobs report the newest stderr lines while they run: `job.on('stderr', ...)`, `job.stderrTail` and `stderrTail` in the snapshot of a running job, relayed by the orchestrator, so a stream job that never exits can still be diagnosed. Executors can feed it with `runtime.stderr(tail)`.

  `fffleet-orchestrator` no longer declares `fffleet-worker` as an optional peer dependency: it made Changesets turn every minor release into a major one (1.x went to 2.0.0 that way). The `process` autoscaling provider still needs `npm install fffleet-worker` or a `command`. New docs: `docs/operations.md` and `docs/upgrading.md`.

### Patch Changes

- Updated dependencies [195a913]
- Updated dependencies [6a98a72]
- Updated dependencies [6a98a72]
  - fffleet@2.1.0

## 2.0.0

### Minor Changes

- 68b25ac: Stream jobs can hand ffmpeg's stdout to the submitter (`stdout: true`, `job.stdout()`, `GET /v1/jobs/:id/stdout`, relayed by the orchestrator), for raw audio or video that a consumer processes as it arrives. `job.endStdin()` (`POST /v1/jobs/:id/stdin/close`) sends EOF to a job's stdin.

### Patch Changes

- 6743a03: `fffleet-worker` loads extra job types from modules listed in `FFFLEET_EXECUTORS`, so jobs that are not ffmpeg (a poller, an analyser) can run on the fleet and be routed by `type:<type>`.
- Updated dependencies [6743a03]
- Updated dependencies [68b25ac]
  - fffleet@2.0.0
  - fffleet-worker@2.0.0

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
  - fffleet-worker@1.0.0

## 0.1.0

### Minor Changes

- 3132e01: First release: job contract v1, the client with local fallback, the worker daemon and the orchestrator.

### Patch Changes

- Updated dependencies [3132e01]
  - fffleet@0.1.0
