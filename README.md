# fffleet

**fast forward fleet**: run ffmpeg jobs on this machine, on one worker, or across a pool of workers, through one client and one job contract.

| Package | What it is |
|---|---|
| [`fffleet`](packages/fffleet) | The client library, the job contract and the local runner. No dependencies. |
| [`fffleet-worker`](packages/fffleet-worker) | A daemon that runs jobs on one machine and serves the job API. Docker images `ghcr.io/jsilvanus/fffleet-worker` (lean: ffmpeg only), `ghcr.io/jsilvanus/fffleet-worker-media` (adds `fffleet-executors`: image and pdf jobs with sharp and poppler, isolated per job) and `ghcr.io/jsilvanus/fffleet-worker-ytdlp` (adds yt-dlp `download` jobs). |
| [`fffleet-executors`](packages/fffleet-executors) | Isolated image (`sharp`) and PDF (`poppler`) executors (`type:image`, `type:pdf`) for workers, bundled in `fffleet-worker-media`. |
| [`fffleet-orchestrator`](packages/fffleet-orchestrator) | Queues jobs and spreads them over registered workers. Docker image `ghcr.io/jsilvanus/fffleet-orchestrator`. |

An application only ever depends on `fffleet`. Where jobs run is configuration:

```js
import { createFleet } from 'fffleet';

// No url: jobs run here. With a url (a worker or an orchestrator, same API): they run there,
// and with fallback 'local' (the default) they run here when the fleet cannot be reached.
const fleet = createFleet({ url: process.env.FFFLEET_URL, token: process.env.FFFLEET_TOKEN });

const job = await fleet.submit({
  kind: 'batch',
  inputs: [{ name: 'src', uri: 'https://example.org/in.mp4' }],
  outputs: [{ name: 'thumb', uri: 'file:///media/out/thumb.jpg' }],
  ffmpeg: { args: ['-ss', '5', '-i', '{{input:src}}', '-frames:v', '1', '{{output:thumb}}'] },
});
job.on('progress', p => console.log(p.pct));
const result = await job.done; // { state: 'succeeded' | 'failed' | 'cancelled', outputs, error, ... }
```

## Documentation

| | |
|---|---|
| [Install and use](docs/getting-started.md) | From one process to a pool of workers with logins, step by step. |
| [Integration guide](docs/integration-guide.md) | Building an application on the client: specs, ids, events, storage, capabilities, streams, custom job types. |
| [Architecture](docs/architecture.md) | Components, a job's life, scheduling, failure model, autoscaling, authentication. |
| [Operations](docs/operations.md) | Production setup, restarts, alerts, troubleshooting. |
| [Security](docs/security.md) | Trust model, hardening checklist, known limitations. |
| [Upgrading](docs/upgrading.md) | What changed between versions. |

## Running a fleet

For a production setup (secrets, persistent files, restarts, alerts, troubleshooting) see [docs/operations.md](docs/operations.md); for what changed between versions, [docs/upgrading.md](docs/upgrading.md).

```sh
FFFLEET_TOKEN=client-secret FFFLEET_WORKER_TOKEN=worker-secret docker compose up --build
```

[`docker-compose.yml`](docker-compose.yml) starts an orchestrator on port 5000 and two workers that share `./media` at `/media`. Without Docker:

```sh
FFFLEET_TOKEN=c FFFLEET_WORKER_TOKEN=w npx fffleet-orchestrator
FFFLEET_ORCHESTRATOR_URL=http://localhost:5000 FFFLEET_WORKER_TOKEN=w PORT=5101 npx fffleet-worker
```

## Autoscaling

Give the orchestrator a config file and it starts workers when jobs wait and removes them when they are idle. Pools are tried in the order they are written, so put free capacity first and paid capacity last. The format is YAML (JSON also works); [`fffleet.example.yaml`](fffleet.example.yaml) is a complete example.

```yaml
publicUrl: https://orchestrator.example.com   # how new workers reach the orchestrator (docker, hetzner)
autoscale:
  scaleUpAfter: 10s     # a job must wait this long before it starts a worker
  idleAfter: 5m
  maxWorkers: 10
pools:
  - name: local
    provider: process   # child processes of the orchestrator, on its own machine
    max: 2
    kinds: [batch]
    slots: auto
  - name: cloud
    provider: hetzner
    max: 5
    kinds: [batch, stream]
    slots: auto
    hetzner: { token: "${HCLOUD_TOKEN}", serverType: cpx41, location: hel1 }
```

```sh
FFFLEET_CONFIG=fffleet.yaml FFFLEET_TOKEN=c npx fffleet-orchestrator    # or --config fffleet.yaml
```

- **Providers:** `process` starts workers beside the orchestrator (install `fffleet-worker`, or set `process.command`). `docker` starts containers on a Docker network the orchestrator shares (mount the Docker socket, set `docker.network`). `hetzner` creates Cloud servers that run the worker image, labelled so a restarted orchestrator finds them again, and deletes them near the end of their paid hour once idle.
- **Pool settings:** `min` (kept running; default 0), `max` (default 1), `kinds`, `slots`, `capabilities`, `env` (given to its workers), `idleAfter`, `maxConcurrentCreates`. A job goes to the first pool that has the kind and capabilities it needs. S3 credentials in a pool's `env` give the pool `scheme:s3`.
- **Slots:** a worker's `slots` (or `FFFLEET_SLOTS`) can be `auto`, sized from its CPU count: batch only gets cores/2 slots, stream only gets cores slots, and a worker taking both gets `default` = cores/2 plus `stream` = cores/4. `auto:N` assumes N cores per slot. Explicit values (`default=2,stream=1`) still work.
- **Kinds:** a worker takes `batch` jobs (finish and exit: encodes), `stream` jobs (run until stopped: relays, live encodes), or both (`FFFLEET_KINDS`, default both). Stream workers are best sized by slots only, and batch workers are the ones to scale down freely.
- **Joining:** each new worker is given its own join secret, derived from the orchestrator's signing key (`FFFLEET_SIGNING_KEY_FILE`) or `autoscale.joinSecret`. Set one of them, or workers started before an orchestrator restart cannot rejoin.
- **Watching:** `GET /v1/pools` (admin) shows instances per pool, and `fffleet_autoscaler_*` metrics count them, creations and removals.
- **Hetzner notes:** the orchestrator must be reachable at `publicUrl` from the new servers (use HTTPS in front of it, or a private `network` with `advertise: private`); the `fffleet-worker` image must be pullable (public on ghcr, or set `hetzner.registry`); restrict the worker port with a firewall.

## Logins: many apps, one orchestrator

Each app that uses the orchestrator gets its own client id and secret and logs in for a short-lived token (OAuth2 client credentials, `POST /v1/auth/token`). Apps never share a secret, and removing an app ends its access.

```sh
export FFFLEET_CLIENTS_FILE=/data/clients.json FFFLEET_SIGNING_KEY_FILE=/data/signing.pem
npx fffleet-orchestrator add-client video-app --scope jobs            # prints the secret once
npx fffleet-orchestrator add-client prometheus --scope metrics
FFFLEET_WORKER_TOKEN=worker-secret npx fffleet-orchestrator
```

```js
const fleet = createFleet({ url: process.env.FFFLEET_URL, clientId: 'video-app', clientSecret: process.env.FFFLEET_SECRET });
```

The client logs in on its first request, reuses the token and logs in again before it expires (and once more on a 401).

- **Scopes.** `jobs` submits and manages jobs, `metrics` reads `/metrics` and service discovery, `tunnel` reads the sshd helpers' data (authorized keys, revoked ports), `admin` does everything and sees every app's jobs. An app can ask for fewer scopes than it has (`scope: 'jobs'`).
- **Ownership.** A job's `owner` is the app that logged in, whatever the spec says. An app sees, cancels and follows only its own jobs; someone else's job answers 404 like a job that does not exist. `admin` and the static token see all.
- **Tokens.** Ed25519-signed JWTs, one hour by default (`FFFLEET_TOKEN_TTL_SECONDS`). Keep the signing key in `FFFLEET_SIGNING_KEY_FILE` (created on first start) so tokens survive a restart; without it they are valid only until the orchestrator restarts. Secrets are stored only as scrypt hashes. The clients file is re-read when it changes, so removing a client takes effect within a second.
- **Workers** fetch the public keys from `GET /v1/auth/keys` and accept the same tokens, so Prometheus can scrape a worker directly. The orchestrator itself reaches workers with `FFFLEET_WORKER_TOKEN`, which also grants admin on the worker: keep workers on a private network.
- **Static token.** `FFFLEET_TOKEN` keeps working beside logins and is treated as admin; it suits one trusted app or scripts.
- **Transport.** Tokens and secrets travel in headers: put the orchestrator behind TLS (a reverse proxy) when it is reachable from anywhere you do not trust.

### External issuer (service tokens)

Instead of (or beside) the orchestrator's own logins, apps, workers and the orchestrator itself can use short-lived tokens from an external OIDC issuer (OAuth2 client credentials, RS256 or EdDSA, public keys from a JWK Set URL). The issuer decides who may do what; fffleet only verifies. Everything is opt-in: with no `FFFLEET_OIDC_*` set nothing changes, and the static token, the clients file and `FFFLEET_WORKER_TOKEN` keep working.

| Role | External scope (default names) | fffleet scope | Can |
|---|---|---|---|
| Submitter | `fleet:submit` | `jobs` | submit, read, follow, cancel **its own** jobs |
| Worker | `fleet:work` | `worker` | register and send heartbeats, nothing else |
| Dispatcher | `fleet:dispatch` | `dispatch` | call a worker's job API for every owner (the orchestrator only) |
| Operator | `fleet:admin` | `admin` | everything; admin tokens never register workers |
| Scraper | `fleet:metrics` | `metrics` | `/metrics` and service discovery |

- **Verification.** Signature (keys cached; an unknown `kid` refetches at most every 30 s, a failed refetch keeps the cached keys), `iss`, `aud`, `exp` and `nbf` (30 s leeway). Only RS256 and EdDSA are accepted; `none` and HMAC are refused. `sub` is the principal and the job owner, so an app that moves from a local login to an issuer client with the same id keeps seeing its jobs (a warning is logged if the clients file and the issuer both know the id). There is no revocation list: the token lifetime and removing the client at the issuer are the revocation.
- **Audiences.** The orchestrator checks its own (`FFFLEET_OIDC_AUDIENCE`), each worker checks another one, so a token for one surface is useless on the other.
- **Workers** register with their own client (`FFFLEET_WORKER_CLIENT_ID`, `FFFLEET_WORKER_CLIENT_SECRET`, `FFFLEET_OIDC_TOKEN_URL`, `FFFLEET_OIDC_REGISTER_RESOURCE`). The orchestrator does not keep a worker's expiring token: it calls the worker with its own dispatch token (`FFFLEET_OIDC_DISPATCH_*`). One lost host is revoked by removing one client, not by rotating `FFFLEET_WORKER_TOKEN` everywhere.
- **Autoscaled workers** keep their per-worker join secrets and need no issuer client. With an issuer configured, `autoscale.joinSecret` is required for non-`process` pools.
- **Apps** use `createFleet({ url, tokenUrl, tokenResource, clientId, clientSecret })` (`tokenResource` is the RFC 8707 `resource` sent with the request).

## Metrics

The orchestrator and every worker serve `GET /metrics` in the Prometheus text format, for tokens with the `metrics` scope (or the static token).

| Where | What |
|---|---|
| Orchestrator (the fleet) | `fffleet_workers`, `fffleet_worker_slots{,_used}`, `fffleet_worker_heartbeat_age_seconds`, `fffleet_worker_draining`, `fffleet_queue_length{class}`, `fffleet_jobs{owner,class,state}`, `fffleet_jobs_submitted_total`, `fffleet_jobs_finished_total{state,code}`, `fffleet_job_wait_seconds` and `fffleet_job_run_seconds` histograms, `fffleet_dispatch_failures_total`, `fffleet_workers_lost_total`, `fffleet_auth_*` |
| Worker (this machine) | `fffleet_slots{,_used}`, the same job metrics for jobs it ran, `fffleet_job_speed` and `fffleet_job_fps` of running jobs, `fffleet_ffmpeg_cpu_seconds` and `fffleet_ffmpeg_resident_memory_bytes` per ffmpeg process (Linux), `fffleet_transfer_bytes_total{direction,scheme}`, host CPUs, load, memory and free work-directory space |
| Both | `process_*`, `fffleet_build_info` |

Workers are not scraped through the orchestrator: each one answers for itself, so a lost worker shows up as a failed scrape (`up == 0`) and the orchestrator needs no second copy of every number. `GET /v1/sd/prometheus` is a Prometheus [HTTP service discovery](https://prometheus.io/docs/prometheus/latest/http_sd/) endpoint listing the registered workers, so you configure only the orchestrator:

```yaml
scrape_configs:
  - job_name: fffleet-orchestrator
    oauth2: { client_id: prometheus, client_secret_file: /etc/prometheus/fffleet-secret, token_url: http://orchestrator:5000/v1/auth/token }
    static_configs: [{ targets: ['orchestrator:5000'] }]
  - job_name: fffleet-workers
    oauth2: { client_id: prometheus, client_secret_file: /etc/prometheus/fffleet-secret, token_url: http://orchestrator:5000/v1/auth/token }
    http_sd_configs:
      - url: http://orchestrator:5000/v1/sd/prometheus
        oauth2: { client_id: prometheus, client_secret_file: /etc/prometheus/fffleet-secret, token_url: http://orchestrator:5000/v1/auth/token }
```

## The job contract (v1)

One resource, `/v1/jobs`, served the same way by a worker and by the orchestrator.

- **Kinds.** A `batch` job ends by itself and has outputs; a `stream` job (a live relay, an HLS encoder) runs until it is cancelled or its input ends.
- **States.** `queued → assigned → staging → running → uploading → succeeded | failed | cancelled`. `assigned` happens only in the orchestrator; `staging` and `uploading` only when there are http(s) inputs or outputs to move.
- **Endpoints.** Inputs and outputs are named URIs used as `{{input:name}}` / `{{output:name}}` in the ffmpeg arguments. `{{inputdir:name}}` is the directory a staged input sits in (each input has its own), for options that take a directory such as `ass=...:fontsdir=`. Workers started with `FFFLEET_CACHE_DIR` keep staged `s3://` and `http(s)://` inputs between jobs, so a large source is downloaded once and checked against its ETag on later jobs.
  - `file:` is used in place, so the path has to exist on the worker (a shared mount).
  - `http(s):` inputs of a batch job are downloaded before ffmpeg starts, and outputs are uploaded with `PUT` after it ends. A stream job hands them to ffmpeg as they are.
  - `s3://bucket/key` (batch jobs) is downloaded before ffmpeg starts or uploaded after it ends (multipart for large files) by a worker that holds S3 credentials. An output ending in `/` is a folder: `{{output:name}}` is a directory and every file ffmpeg writes there is uploaded under that prefix, e.g. `'-hls_segment_filename', '{{output:hls}}/seg%03d.ts', '{{output:hls}}/index.m3u8'`. Such jobs go only to workers that report `scheme:s3`.
  - `rtmp(s):`, `srt:`, `udp:`, `tcp:`, `rtsp:` and `rtp:` always go to ffmpeg as they are.
- **Ids.** The client picks the id. Submitting the same id and spec again returns the existing job (200), and a different spec under the same id is a conflict (409). A retry or a local fallback can therefore never run a job twice.
- **Classes and slots.** Every job draws a slot from the pool named by its `class` (`default` unless set). A worker with `FFFLEET_SLOTS=default=2,stream=1` keeps one slot for streams that batch work cannot take.
- **Placement.** `requires: ['filter:ass', 'font:DejaVu Sans']` sends a job only to workers that report those capabilities. Workers detect `type:ffmpeg`, `ffmpeg:<version>`, `filter:*`, `encoder:*` and `font:*`, and you can add your own with `FFFLEET_CAPABILITIES` (for example `mount:/media`). `FFFLEET_PROBE=mediamtx=10.1.2.3:8554` makes a worker test that host with a TCP connect every 30 s and advertise `net:10.1.2.3:8554` and `net:mediamtx` only while it connects, so `requires: ['net:mediamtx']` lands only where the host is reachable.
- **Priority** (-1000..1000) orders the queue. **workerPreference** is an optional ordered list of worker IDs (and a strict allowlist): the first eligible worker is chosen, with immediate fallback to the next eligible worker to preserve throughput. For example, `['assisting-pc', 'operator-pc', 'pi']` prefers the assisting PC without waiting for it; `['pi']` makes a hardware job Pi-only. Without it, least-loaded placement is unchanged. **timeoutMs** fails a job that runs too long. **stdin: true** keeps ffmpeg's stdin open for `POST /v1/jobs/:id/stdin`. **type** picks the executor (`ffmpeg` by default). A worker started with `FFFLEET_EXECUTORS=./my-job.js,some-package` also runs the types those modules export (each default-exports `{ type, run(spec, runtime) }` or an array of them, `run` is what `executors` takes in `createWorker`) and claims `type:<type>`, so the orchestrator sends such jobs only to workers that have it; the spec's `<type>` property carries the payload. **redact: ["secret"]** replaces each listed value with `***` in stderr tails and job events (ffmpeg prints output URLs, so list a stream key here). The spec itself is not changed. **stdout: true** (stream jobs) hands ffmpeg's `pipe:1` to `GET /v1/jobs/:id/stdout` (`job.stdout()` in the client): raw audio or video bytes to a consumer, one reader per job. No `-progress` is reported for such a job, and ffmpeg stalls while nobody reads.
- **Variants.** `variants` (at most 16) lets one job change with where it lands. After placement the first variant whose `when` fits the chosen worker is applied: `when.workers` matches any listed worker ID, `when.capabilities` needs all listed capabilities (both must hold when both are set). A variant's `ffmpeg`, `inputs`, `outputs` and type section (`<type>` for other executors) replace the base ones and its `labels` are added; nothing else can change, and placement (`requires`, `class`, `workerPreference`) uses the base spec. Without a fitting variant the base spec runs. Each variant is validated as a full spec at submit time. The worker receives the resolved spec without `variants`; the job's `variant` (on the `assigned` event, the snapshot and `job.variant` in the client) names the one used (`variant-<index>` unless `name` is set), or is `null`. A client reading `stdout` should check `job.variant` before parsing the bytes. Example: raw frames on the host that consumes them, MJPEG elsewhere to cut traffic:

  ```js
  await fleet.submit({
    kind: 'stream', stdout: true, workerPreference: ['host-a', 'host-b'],
    inputs: [{ name: 'cam', uri: 'rtsp://cam.local/stream' }],
    ffmpeg: { args: ['-i', '{{input:cam}}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x360', 'pipe:1'] },
    variants: [{ name: 'mjpeg', when: { workers: ['host-b'] },
      ffmpeg: { args: ['-i', '{{input:cam}}', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-s', '640x360', 'pipe:1'] } }],
  });
  ```
- **Probing.** `type: 'ffprobe'` (batch) runs ffprobe on one input (`file:`, `http(s):` or `s3:`, no outputs) and returns its JSON inline as `outputs: [{ name: 'probe', uri: 'inline:', bytes, data }]`; `ffprobe: { show: ['format', 'streams'] }` picks the sections (also `chapters`, `programs`). Workers claim `type:ffprobe` when ffprobe is installed.
- **Inline results.** A batch output with `uri: 'inline:'` returns its result in the job snapshot instead of an endpoint. ffmpeg writes it to `{{output:name}}` (give the muxer with `-f`, the file has no extension), and the worker reads it back: JSON (`contentType: 'application/json'`) comes as `data`, anything else as `base64`. `maxBytes` caps it (default 1 MiB, at most 8 MiB); a larger result fails the job with `OUTPUT_TOO_LARGE`, and invalid JSON with `OUTPUT_INVALID`. The job needs the `result:inline` capability, which the contract adds to `requires` for you. Stream jobs cannot have inline outputs. The data appears in the final event and the job's snapshot, not in progress events or `GET /v1/jobs` lists, and the orchestrator's state file keeps the size and type but not the payload.
- **Flash analysis.** `type: 'flash-analysis'` (batch, built in; needs ffmpeg) samples one video at `sampleFps` (default 25) and scales frames to `width` (default 64), then reports WCAG 2.3.1 general and red flash intervals inline: counts, the most in any one second, and whether more than three fell in one second. The payload is `'flash-analysis': { standard: 'wcag-2.3.1', sampleFps?, width?, maxSeconds? }`, with exactly one inline output for the report. It reports facts and makes no pass or fail decision. The rule approximates WCAG 2.3.1 and has not been validated against a reference clip set; the report's `limitations` say so.
- **Events.** `GET /v1/jobs/:id/events` is a Server-Sent Events stream of `event: job` messages, each with a `seq`. Reconnecting with `Last-Event-ID` resumes after that event. The stream ends with the final event.

| Route | |
|---|---|
| `GET /v1/health` | No auth. |
| `GET /ui/` | Orchestrator only. Static dashboard (logs in via `POST /v1/auth/token` with an `admin` client). |
| `POST /v1/auth/token` | Orchestrator only. Client credentials in, bearer token out (see Logins). |
| `GET /v1/auth/keys` | Orchestrator only, public. The token signing keys (JWKS). |
| `GET /metrics` | `metrics` scope. Prometheus text format. |
| `GET /v1/sd/prometheus` | Orchestrator only, `metrics` scope. Workers as Prometheus targets. Tunnel workers point at the orchestrator. |
| `GET /v1/workers/:id/metrics` | Orchestrator only, `metrics` scope. Proxies a tunnel worker's `/metrics`. Other workers are not proxied. |
| `GET /v1/capabilities` | Slots, queue length and capabilities (summed over the pool on the orchestrator). |
| `POST /v1/jobs` | 201 started, 202 queued, 200 already known, 409 id conflict, 422 invalid spec, 503 queue full (with `retry-after`). |
| `GET /v1/jobs`, `GET /v1/jobs/:id` | Snapshots. |
| `DELETE /v1/jobs/:id` | Cancels (202). |
| `GET /v1/jobs/:id/events` | SSE, see above. |
| `POST /v1/jobs/:id/stdin` | Raw body written to ffmpeg. |
| `POST /v1/jobs/:id/stdin/close` | Ends ffmpeg's stdin (EOF), after the last write. |
| `GET /v1/jobs/:id/stdout` | `stdout: true` jobs: ffmpeg's stdout as a binary stream. The orchestrator waits while the job is queued. 409 if taken. |
| `POST /v1/workers/register` | Orchestrator only, worker token. Also the heartbeat. |
| `GET /v1/pools` | Orchestrator only, `admin` scope. Autoscaling pools and instance counts. |
| `GET /v1/workers`, `POST /v1/workers/:id/drain` | Orchestrator only, `admin` scope. |
| `POST /v1/workers/enroll` | Enrol token (`FFFLEET_ENROLL_TOKEN`). Body `{ id, publicKey }` (one `ssh-ed25519` line). Returns the worker's secret once and its tunnel parameters. |
| `POST /v1/workers/:id/rotate-key` | The worker's own secret. Body `{ publicKey }`. The old key keeps working for 5 minutes. |
| `GET /v1/tunnels`, `POST /v1/tunnels/:id/revoke`, `POST /v1/tunnels/:id/forget` | `admin` scope. List tunnel enrolments; revoking drops the worker and ends its key (the id stays blocked); forgetting a revoked enrolment, after the port hold, lets the id enrol again. |
| `GET /v1/tunnel/authorized-keys?fp=`, `GET /v1/tunnel/revoked` | `tunnel` scope, for the sshd helpers. Plain text: authorized_keys lines, and revoked ports one per line. |

Errors look like `{ "error": { "code": "QUEUE_FULL", "message": "..." } }`.

## Storage

fffleet has no storage of its own: inputs and outputs are wherever their URIs point.

- **Shared volume:** `file:` paths that every worker mounts (the compose example uses `/media`).
- **S3 or S3-compatible (MinIO, Ceph, Garage, ...):** give workers credentials and use `s3://` URIs. Workers read `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN` and `AWS_REGION`, and for non-AWS stores `FFFLEET_S3_ENDPOINT` (and `FFFLEET_S3_PATH_STYLE=1`, the usual setting for MinIO). For the local runner pass `local: { s3: s3ConfigFromEnv() }` to `createFleet`.
- **Presigned URLs:** without credentials on the workers, `https://` presigned GET and PUT URLs work for single files (one PUT, so at most 5 GB on S3).

## Failure handling

- A worker sends a heartbeat (`FFFLEET_HEARTBEAT_MS`, 5 s by default) listing its unfinished jobs.
  - A worker that is silent for `FFFLEET_HEARTBEAT_TIMEOUT_MS` (15 s) is dropped, and its jobs fail with `WORKER_LOST`.
  - So does a job its heartbeat stops listing, which happens when the worker restarted.
- A worker that answers a dispatch with 5xx gets no new jobs for a while, and the job goes back to the queue. A 4xx fails the job with `DISPATCH_REJECTED`.
- The orchestrator keeps its jobs in memory, and in a SQLite file when `FFFLEET_STATE_FILE` is set. With the file, a restart brings queued jobs back and picks up running batch jobs again; without it the orchestrator forgets its queue while the workers finish what they were running. See [operations.md](docs/operations.md#restarts-and-upgrades).

## Development

```sh
npm install
npm test            # unit tests (workspaces, types, deploy helpers), then the end-to-end tests (needs ffmpeg on PATH)
npm run test:unit   # workspace unit tests, TypeScript checks, and tunnel deploy helper tests
npm run test:e2e    # an orchestrator and two workers as real processes, streaming red and green
```

Releases use [Changesets](https://github.com/changesets/changesets):

1. A pull request with a user-visible change adds a changeset (`npm run changeset`).
2. On `main`, the release workflow keeps a **Version Packages** pull request up to date.
3. Merging that pull request publishes the four packages (`fffleet`, `fffleet-worker`, `fffleet-orchestrator`, `fffleet-executors`) to npm (trusted publishing, no token) and pushes all four images (`fffleet-worker`, `fffleet-worker-media`, `fffleet-worker-ytdlp`, `fffleet-orchestrator`) to ghcr.io under the new version (`linux/amd64` and `linux/arm64`).

The four packages always share a version.

## License

[EUPL-1.2](LICENSE)
