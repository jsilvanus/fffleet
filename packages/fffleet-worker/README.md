# fffleet-worker

Runs ffmpeg jobs on one machine and serves the [fffleet](https://www.npmjs.com/package/fffleet) job API. It can be used on its own (clients point straight at it) or registered with an [orchestrator](https://www.npmjs.com/package/fffleet-orchestrator).

```sh
npx fffleet-worker                       # needs ffmpeg on PATH
docker run -p 5100:5100 -e FFFLEET_TOKEN=secret ghcr.io/jsilvanus/fffleet-worker
```

| Variable | Default | |
|---|---|---|
| `PORT`, `HOST` | `5100`, `0.0.0.0` | |
| `FFFLEET_TOKEN` | `FFFLEET_WORKER_TOKEN` | Bearer token callers must send (full access, and what the orchestrator uses). With neither set the API is open. |
| `FFFLEET_KEYS_URL` | the orchestrator's `/v1/auth/keys` when a token and an orchestrator are set | Also accept tokens the orchestrator issued, with their scopes. |
| `FFFLEET_OIDC_ISSUER`, `FFFLEET_OIDC_JWKS_URL`, `FFFLEET_OIDC_AUDIENCE` | | Accept tokens from an external OIDC issuer (the orchestrator's `fleet:dispatch` token, audience = this worker's resource identifier). Scope names: `FFFLEET_OIDC_SCOPES`, as on the orchestrator. |
| `FFFLEET_WORKER_CLIENT_ID`, `FFFLEET_WORKER_CLIENT_SECRET`, `FFFLEET_OIDC_TOKEN_URL`, `FFFLEET_OIDC_REGISTER_RESOURCE` | | Register and send heartbeats with a token from the issuer (scope `fleet:work`, `FFFLEET_OIDC_REGISTER_SCOPE` to change it; the resource is the orchestrator's audience) instead of `FFFLEET_WORKER_TOKEN`. A fresh token is fetched as needed. The worker id must equal the client id, or start with the orchestrator's worker id prefix. |
| `FFFLEET_SLOTS` | `default=2` | Slot pools, e.g. `default=2,stream=1`, or `auto` (from the CPU count) / `auto:4` (4 cores per slot). |
| `FFFLEET_KINDS` | `batch,stream` | Job kinds this worker takes. Others get 422 `UNSUPPORTED_KIND`, and the orchestrator does not send them. |
| `FFFLEET_CAPABILITIES` | | Extra capabilities, comma separated, e.g. `mount:/media,site:hel1`. |
| `FFFLEET_PROBE` | | Hosts to test with a TCP connect, comma separated `[alias=]host:port`, e.g. `mediamtx=10.1.2.3:8554,db.internal:5432`. While one connects the worker advertises `net:<host>:<port>`, plus `net:<alias>` (or `net:<host>` for a host name without alias). A job with `requires: ['net:mediamtx']` then only runs where that host is reachable, and a worker that loses it drops out of scheduling by itself. |
| `FFFLEET_PROBE_INTERVAL_MS` | `30000` | How often the probes run. |
| `FFFLEET_ORCHESTRATOR_URL` | | Register and heartbeat here. A comma-separated list, primary first, makes failover lists: the worker registers with one at a time and moves to the next after `FFFLEET_FAILOVER_AFTER` missed heartbeats (default 3). While on a fallback it checks the primary's `/v1/auth/keys` each beat and goes back once the primary has answered for `FFFLEET_RETURN_AFTER_MS` (default 60000; the hold-down against flapping). Jobs running when the switch happens fail with `WORKER_LOST` on the orchestrator that lost them, as before, so callers retry. Tunnel enrolment and the keys URL use the first URL only. |
| `FFFLEET_WORKER_TOKEN` | | Token for the orchestrator. |
| `FFFLEET_ADVERTISE_URL` | listen URL | URL the orchestrator should call this worker on. |
| `FFFLEET_TUNNEL` | `off` | `auto` for a worker behind NAT: enrols with `FFFLEET_ENROLL_TOKEN` and keeps an `ssh -R` reverse tunnel to the orchestrator's sshd host. Needs `FFFLEET_ORCHESTRATOR_URL` and `FFFLEET_STATE_DIR`. The orchestrator then calls the worker through the tunnel with the worker's own secret, which the worker accepts as its token; `FFFLEET_TOKEN` is replaced by it. |
| `FFFLEET_ENROLL_TOKEN` | | The orchestrator's enrol token. Needed only the first time (or when the state directory is gone). |
| `FFFLEET_STATE_DIR` | | Keeps `tunnel.json` (the worker secret, 0600), the ed25519 key pair and `known_hosts`. Keep it across restarts. |
| `FFFLEET_SSH_BIN`, `FFFLEET_SSH_KEYGEN_BIN` | `ssh`, `ssh-keygen` | System OpenSSH binaries for the tunnel. |
| `FFFLEET_WORKER_ID` | `worker-<hostname>` | |
| `FFFLEET_HEARTBEAT_MS` | `5000` | |
| `FFFLEET_WORK_DIR` | `$TMPDIR/fffleet` | Scratch space for staged inputs and outputs. |
| `FFFLEET_CACHE_DIR` | | Keep staged `s3://` and `http(s)://` inputs here between jobs (hard-linked, checked against the object's ETag). Off when unset. |
| `FFFLEET_EXECUTORS` | | Comma-separated modules (package names or paths) that add job types. Each default-exports `{ type, run(spec, runtime) }` or an array of them. The worker then claims `type:<type>`. |
| `FFFLEET_CACHE_MAX_SIZE` | `20GB` | Least recently used inputs are removed above this. |
| `FFMPEG_PATH` | `ffmpeg` | |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | | Enable `s3://` inputs and outputs and the `scheme:s3` capability. Also `AWS_SESSION_TOKEN`, `AWS_REGION`. |
| `FFFLEET_S3_ENDPOINT`, `FFFLEET_S3_PATH_STYLE` | AWS, off | For S3-compatible stores, e.g. `http://minio:9000` and `1`. |

The worker detects `type:ffmpeg`, `ffmpeg:<version>`, `filter:*`, `encoder:*` and `font:*` capabilities at start-up.

The Docker image is Debian's ffmpeg build, with x264, x265, vpx, aom, lame, opus, libass and freetype, plus DejaVu fonts.

## Download jobs (yt-dlp)

`FFFLEET_EXECUTORS=fffleet-worker/executors/download` (or the `fffleet-worker-ytdlp` image, which has it and yt-dlp) adds job type `download`; the worker then claims `type:download`. `YTDLP_PATH` overrides the yt-dlp binary.

### Images: lean and media

Both images come from `docker/worker.Dockerfile`, one file with two build targets:

- **`fffleet-worker`** (`--target lean`, the default): Node.js and ffmpeg. Burst workers use this one. It starts faster and has no sharp or poppler.
- **`fffleet-worker-media`** (`--target media`): the same plus `fffleet-executors` (`FFFLEET_EXECUTORS=fffleet-executors`), with sharp and `poppler-utils`. Its `image` and `pdf` jobs run isolated, one child process per job, so a crash fails only that job. It is the always-on pool for image work: give it `min: 1`, its own class and the `type:image` capability. Interactive requests must not depend on a burst boot.

Both are published to ghcr.io with the same version tag on each release.

```js
{ type: 'download',
  download: { url: 'https://…', format: 'bv*+ba/b', extraArgs: ['--limit-rate', '5M'] },  // url must be http(s)
  inputs:  [{ name: 'cookies', uri: 's3://bucket/tmp/cookies.txt' }],   // optional Netscape cookies.txt
  outputs: [{ name: 'video', uri: 's3://bucket/out/video.mp4' },
            { name: 'cookies-out', uri: 's3://bucket/tmp/cookies-out.txt' }] }  // optional
```

**Credentials are a cookies.txt passed as an input**, so they travel like any other file (`s3:`, `http(s):` or `file:`) and never appear in the job spec, logs or errors. Stage the cookie file in a private object, and delete it when the job ends. yt-dlp rewrites its cookie file, so the executor works on a copy in the job's work directory; `cookies-out` is uploaded only when yt-dlp changed it, so you can store the refreshed cookies. `extraArgs` refuses options that run commands or touch other files (`--exec`, `--output`, `--cookies`, config and plugin options). Progress comes from yt-dlp's percentages and cancelling the job stops yt-dlp.

Programmatic use: `import { createWorker } from 'fffleet-worker'`. Pass `executors` to add job types other than ffmpeg.

`GET /metrics` (Prometheus text format, `metrics` scope or the static token) reports slots, running jobs with their encoding speed and fps, ffmpeg CPU and memory, bytes staged and uploaded, and host load and memory.

See also the [install and use guide](https://github.com/jsilvanus/fffleet/blob/main/docs/getting-started.md) and [security notes](https://github.com/jsilvanus/fffleet/blob/main/docs/security.md).

License: EUPL-1.2
