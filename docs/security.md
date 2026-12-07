# Security

What fffleet protects, what it deliberately does not, and how to deploy it safely. Read this before exposing an orchestrator or a worker beyond localhost.

## Trust model in one paragraph

**Whoever can submit a job is trusted to run `ffmpeg` with arbitrary arguments as the worker's operating-system user.** fffleet authenticates *who* may submit and keeps apps from seeing each other's jobs; it does not sandbox ffmpeg. Treat the `jobs` scope like shell access to the worker for ffmpeg-shaped commands, and give workers only the privileges and network reach you are willing to give those apps.

## What a job can do

Because `ffmpeg.args` and the endpoint URIs come from the submitter:

- `file:` inputs and outputs, and any path in the arguments, are read and written **as the worker user** (`mkdir -p` is done for `file:` outputs). A job can overwrite any file that user can write and read any file it can read.
- `http(s):` inputs are fetched by the worker, which can reach the worker's network: internal services, cloud metadata (`169.254.169.254`) and so on (server-side request forgery from the submitter's point of view). Redirects are followed.
- ffmpeg can open playlists, concat lists, subtitle files and `http` sources that reference further URLs or local files. fffleet does not add `-protocol_whitelist`.
- The `ffprobe` job type reads the same way.
- Custom executors (`FFFLEET_EXECUTORS`) are code loaded into the worker. An executor marked `isolate: true` runs each job in a child process instead (see *Isolated executors* below), so a crash, an out-of-memory error or a hang fails that one job; the rest of the worker is unaffected. Isolation does not make the code safe: the child runs as the same user with the same file access.

None of this is a bug; it is the contract. It means:

1. **Never build `ffmpeg.args` or URIs from untrusted text** (user uploads' file names, form fields) without validating them in your application. Prefer fixed argument templates and pass only validated values (numbers, enumerated names).
2. **Run workers as an unprivileged user, preferably in a container** with only the media it needs mounted (the supplied image runs as `node`), no host mounts of credentials, and no access to the metadata service or internal networks it does not need.
3. **One fleet per trust level.** Do not share workers between an app you trust and one whose job specs you do not control.

## Authentication

| Surface | Open by default? | How to close it |
|---|---|---|
| Worker API | **Yes**, when neither `FFFLEET_TOKEN` nor `FFFLEET_WORKER_TOKEN` is set. | Set a token. The worker logs a warning when open and listening beyond loopback. |
| Orchestrator job API | **Yes**, when neither `FFFLEET_TOKEN` nor a clients file is set (it logs this). | Set `FFFLEET_TOKEN` and/or `FFFLEET_CLIENTS_FILE`. |
| `POST /v1/workers/register` | **Yes**, when neither `FFFLEET_WORKER_TOKEN` nor an external issuer is set, *even if the job API is protected*. Anyone who can reach the orchestrator could then register a worker and be sent jobs (and the specs in them). | Always set `FFFLEET_WORKER_TOKEN`. The orchestrator logs a warning when auth is on and the worker token is missing. |
| `GET /v1/health`, `GET /v1/auth/keys` | Yes, by design (no secrets). | n/a |

The defaults bind `0.0.0.0` so containers work. Outside containers, set `HOST=127.0.0.1` (or a private interface) unless you mean to expose the port.

### Tokens and secrets

- App secrets are 256-bit random values stored only as scrypt hashes (`clients.json`, mode 0600). `add-client` prints the secret once; it cannot be recovered, only replaced (`add-client` again with the same id).
- Access tokens are Ed25519-signed JWTs, one hour by default. Removing a client deletes its access within a second (the clients file is re-read and `sub` is checked on every request). Protect and back up the signing key file: anyone holding it can mint admin tokens. Rotate by replacing the file and restarting; all tokens and (without `autoscale.joinSecret`) all autoscaled workers' join secrets change with it.
- The **worker token** grants admin on workers. It is held by the orchestrator and by workers, never by apps.
- Autoscaled workers get their own join secrets, not the worker token.
- Comparison of static tokens is constant-time up to length.

### External issuer tokens

With `FFFLEET_OIDC_*` set, the orchestrator and workers also accept tokens from an external OIDC issuer (see the README, "External issuer"). What changes for security:

- Splits the shared worker token: registering a worker needs `worker`, calling a worker needs `dispatch` for the worker's audience, submitting needs `jobs`. A leaked submit token cannot join the fleet and a leaked worker credential cannot submit jobs. One worker host is one issuer client, so a lost machine is revoked alone.
- Verification checks signature, `iss`, `aud`, `exp`, `nbf` and an algorithm allow-list (RS256, EdDSA). A token minted for one audience is refused on the other surface.
- **Revocation is the token lifetime** (the issuer's, typically minutes) plus removing the client at the issuer; there is no `isActive` check as for local logins. Keep `admin` on the static token or local logins if that is too slow.
- `dispatch` sees and controls every owner's jobs on the surface whose audience it was minted for. Give it to the orchestrator only.
- With an issuer configured and no `FFFLEET_WORKER_TOKEN`, registration is closed to anonymous workers; only `worker` tokens (worker id = the token's `sub`, or the configured prefix) and autoscaled join secrets get in. Admin tokens never register workers.
- Autoscaled cloud workers should not carry an issuer client secret (it would sit in cloud-init `user_data`): they keep their per-worker join secrets, and `autoscale.joinSecret` becomes mandatory so those secrets no longer derive from the signing key.

### Isolation between apps

An app with the `jobs` scope can list, read, follow, cancel, write to and read from the stdin/stdout of **its own** jobs only; another app's job answers 404 (the same as a missing job). `admin` and the static token see everything. Caveat: job ids are one namespace, so submitting an id another app already used answers 409 (which reveals that the id exists). Prefix ids with the app name.

### Transport

Tokens and client secrets travel in HTTP headers/bodies. fffleet serves plain HTTP: terminate TLS in front of the orchestrator (Caddy, nginx, Traefik) whenever the path between apps and orchestrator is not a network you fully control. Keep orchestrator-to-worker traffic on a private network (it carries the worker token and job specs). Ordinary reverse proxies work; disable response buffering for `/v1/jobs/:id/events` and `/stdout` (the servers send `x-accel-buffering: no`).

## Isolated executors

An executor with `isolate: true` (`fffleet/src/isolate.js`) runs each job in a forked Node child process. Parent and child talk over IPC only: the spec, progress, state and the result cross it as JSON.

- **A crash costs one job.** A child that exits without an answer fails its job with `EXECUTOR_CRASHED` (exit code and signal in `details`). Out-of-memory fails it with `EXECUTOR_OUT_OF_MEMORY`. The worker keeps serving its other jobs.
- **Memory:** the child's V8 heap is limited by `memoryMb` (default 512). Native memory, such as libvips buffers or poppler, is not counted by V8: set container limits for that.
- **Cancel and timeout** send the child an abort over IPC. A child still alive after 5 seconds is killed with SIGKILL. A job that has no `timeoutMs` in its spec can have an executor default `timeoutMs`.
- **Not shared with the parent:** the input cache (two processes must not share its index), and any function object. The module must be loaded by file URL in the child, so only executors exported from a module can be isolated.
- **The child's environment is reduced.** The child gets only the system variables a program needs (`PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`/`TMP`/`TEMP`, the Windows system paths, `NODE_ENV`), `VIPS_*` tuning, and the names listed in the descriptor's `env` array. Worker tokens (`FFFLEET_TOKEN`, `FFFLEET_WORKER_TOKEN`, `FFFLEET_ENROLL_TOKEN`), cloud keys (`AWS_*`) and OIDC client secrets stay in the parent. Images and PDFs are parsed by native code, so this keeps a parser bug from reading them. Add a name to `env` only when the executor needs it. Secrets in `spec.redact` are removed from stderr tails.
- **The child stops with its worker.** If the worker's IPC channel closes, the child aborts its job and exits within 2 seconds.

## Tunnel workers

A tunnel worker reaches the orchestrator through an `ssh -R` forward to an sshd host. The design is in [operations.md](operations.md#tunnel-workers-a-worker-the-orchestrator-cannot-call) and the sshd side in [`deploy/tunnel/`](../deploy/tunnel/README.md).

- **Three separate secrets, never reused.** The shared **enrolment token** can only enrol a new worker id. Each worker has its own **per-worker secret** (stored 0600 on the worker, only a hash on the orchestrator), which can register, heartbeat and rotate its own key and nothing else. The **worker token** keeps its existing meaning. A leaked enrolment token does not grant job or admin access; a leaked worker secret does not grant other workers' ports.
- **The orchestrator decides the address.** For a tunnel worker, the orchestrator uses the address it stored at enrolment and ignores the `url` in a later registration, so a worker cannot redirect dispatches to another host.
- **A tunnel key can open one port and nothing else.** The key line sent by the sshd helper is `restrict,port-forwarding,permitlisten="<bind>:<port>",command="/bin/false"`. It allows one remote listener, no local forwards, no pty, no agent, no X11 and no user rc. The helper prints a key only when its output has exactly that shape, and prints nothing on any error, so a broken or hostile response fails closed.
- **The sshd account is locked down.** The `fftunnel` account has a nologin shell, and its `Match` block sets `AllowTcpForwarding remote`, `PermitTTY no`, `AuthorizedKeysFile none` and `MaxSessions 1`. Keys come only from the helper. The helper runs as a separate unprivileged account and talks to the orchestrator with the static sshd token (`FFFLEET_TUNNEL_TOKEN`, `tunnel` scope only) from a root-owned file. That token is accepted on the two helper endpoints and nowhere else, so a leak of the sshd host does not give job, worker or admin access, and it does not need the admin token on the sshd host.
- **Revocation has two steps.** The orchestrator stops issuing the key at once, and the reaper ends the live session within about 10 seconds. The reaper signals only sshd sessions of the tunnel account.
- **Revocation is permanent until an operator forgets the id.** The shared enrolment token cannot re-enrol a revoked id, nor take over an id that is registered as a non-tunnel worker or run by the autoscaler, and one public key can serve one enrolment only. A compromised worker therefore cannot undo its own revocation or move onto another worker's port. Forgetting a revoked id is an admin action (`tunnels forget`), and only after the port hold has passed, so the reaper still sees the port while a session may be live.
- **Keys expire.** Keys have a lifetime (`FFFLEET_TUNNEL_KEY_TTL`, default 7 days) and are rotated at half of it. A key that is not rotated stops working on its own.
- **A compromised worker can still run jobs** for whoever sends them to it. The existing trust model applies: use `placement` and `requires` so untrusted jobs do not land on LAN workers.
- **A job can read the tunnel worker's state directory.** Jobs read and write files as the worker's user, and nothing stops a job from opening `FFFLEET_STATE_DIR`. That directory holds the worker secret (`tunnel.json`) and the ssh private key. Anyone who can submit a job to a tunnel worker can therefore take its secret and key. Route only jobs from trusted apps to tunnel workers, with `placement` and `requires` (for example a capability that only tunnel workers advertise), and keep `FFFLEET_STATE_DIR` readable only by the worker user. Do not give an untrusted app a `requires` that matches a tunnel worker.
- **Scope of the sshd host.** The sshd host holds no job data and no keys except its tunnel token. Do not give it database access or the orchestrator's signing key.

The sshd host's token (`FFFLEET_TUNNEL_TOKEN`), the enrolment token and the worker secrets are secrets: rotate them when someone leaves or a machine is lost, and never reuse job, worker or admin tokens for them.

## Data at rest

- Job specs and results are stored in the orchestrator's SQLite file (`FFFLEET_STATE_FILE`) and returned in snapshots: input/output URIs, arguments, labels, ffmpeg stderr tails. **Do not put long-lived credentials in URIs or arguments**; use presigned URLs with short expiry or worker-held S3 credentials.
- The Hetzner provider writes the worker's environment (including S3 keys from `pool.env` and the join secret) into the server's cloud-init `user_data`, which is readable through the Hetzner API with your project token and from inside the VM via the metadata service. Use scoped, rotatable S3 keys for autoscaled workers.
- The input cache (`FFFLEET_CACHE_DIR`) keeps downloaded media on the worker, keyed by URI, and is shared by all jobs on that worker.

## Autoscaling privileges

- The `docker` provider needs the Docker Engine socket, which is root-equivalent on that host. Prefer a socket proxy limited to container create/start/delete/list, or run the orchestrator on a dedicated host.
- The `process` provider starts workers as the orchestrator's user and passes them the orchestrator's environment except `FFFLEET_*` (so `AWS_*` and similar are inherited by those workers).
- Restrict the worker port on cloud servers with a firewall (`hetzner.firewalls`) to the orchestrator's address and your Prometheus.

## Hardening checklist

- [ ] Tokens set on **both** the job API and worker registration (`FFFLEET_WORKER_TOKEN`).
- [ ] Orchestrator behind TLS; workers on a private network, not published to the internet.
- [ ] A login (`add-client`) per app, minimum scope; the static token kept for operators.
- [ ] `FFFLEET_SIGNING_KEY_FILE` on a persistent, backed-up volume with tight permissions.
- [ ] Workers unprivileged, containerised, with minimal mounts and egress.
- [ ] Rate-limit `POST /v1/auth/token` at the proxy (each attempt costs a scrypt hash, so floods can occupy the thread pool).
- [ ] Application validates everything it interpolates into specs.
- [ ] Alerts on `fffleet_auth_login_failures_total` and unexpected `fffleet_workers`.

## Known limitations

These came out of the 2026-10 code review. They are documented rather than changed because they alter behaviour or need design decisions.

1. **No sandbox or path allow-list for `file:` and ffmpeg arguments** (see above). A configurable allow-list of `file:` roots would help for well-behaved clients but cannot contain arbitrary `ffmpeg.args`.
2. **Local fallback after an ambiguous failure can run a job twice.** If the remote accepted the job but the response was lost (timeout, connection reset), the client treats it as unreachable and runs the job locally while the remote may also run it. Idempotency protects a *retry against the fleet*, not a fallback. Use `fallback: 'none'` for jobs with side effects that must not repeat, or make outputs idempotent.
3. **Job ids are a single namespace** across apps (409 reveals existence). Prefix ids.
4. **No login rate limiting** in the orchestrator itself.
5. **A client that disconnects from an orchestrator-relayed `/stdout`** stops the relay but leaves the worker-side reader attached, so ffmpeg stalls until the job is cancelled or times out. Cancel the job when you abandon its stdout.
6. **Presigned URLs and arguments are persisted** in the state file and returned to the owner and admins.
7. **`add-client` is a local file operation**: run it on the host that has the clients file; the orchestrator picks changes up within a second. It is not an API.
8. **Join secrets derive from the signing key file's bytes** when `autoscale.joinSecret` is not set (one key serving two purposes). Set `autoscale.joinSecret` explicitly to decouple them.

Report vulnerabilities privately through GitHub's "Report a vulnerability" on the repository's Security tab.
