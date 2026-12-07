# fffleet-orchestrator

One [fffleet](https://www.npmjs.com/package/fffleet) job API in front of many [workers](https://www.npmjs.com/package/fffleet-worker).

- Jobs wait in a priority queue. Each one goes to the least loaded worker that has a free slot in the job's class and every capability the job `requires`.
- The orchestrator relays that worker's events to clients.
- Jobs on a worker that stops sending heartbeats fail with `WORKER_LOST`.

```sh
FFFLEET_TOKEN=client-secret FFFLEET_WORKER_TOKEN=worker-secret npx fffleet-orchestrator
docker run -p 5000:5000 -e FFFLEET_TOKEN=... -e FFFLEET_WORKER_TOKEN=... ghcr.io/jsilvanus/fffleet-orchestrator
```

| Variable | Default | |
|---|---|---|
| `PORT`, `HOST` | `5000`, `0.0.0.0` | |
| `FFFLEET_TOKEN` | | A static token with full access. |
| `FFFLEET_CLIENTS_FILE` | | Apps that may log in (`POST /v1/auth/token`). Add one with `fffleet-orchestrator add-client <id> --scope jobs`. |
| `FFFLEET_SIGNING_KEY_FILE` | | Ed25519 key for tokens, created when missing. Without it tokens end at a restart. |
| `FFFLEET_TOKEN_TTL_SECONDS` | `3600` | |
| `FFFLEET_WORKER_TOKEN` | | Token workers register with. The orchestrator also sends it when it calls workers. With an issuer configured and no worker token, only issuer tokens with the `worker` scope and autoscaled workers' join secrets may register. |
| `FFFLEET_OIDC_ISSUER`, `FFFLEET_OIDC_JWKS_URL`, `FFFLEET_OIDC_AUDIENCE` | | Also accept tokens (RS256 or EdDSA) from an external OIDC issuer: expected `iss`, where its public keys are, and this orchestrator's resource identifier (`aud`). See [External issuer](https://github.com/jsilvanus/fffleet#external-issuer-service-tokens). |
| `FFFLEET_OIDC_SCOPES` | `fleet:submit=jobs,fleet:work=worker,fleet:dispatch=dispatch,fleet:admin=admin,fleet:metrics=metrics` | Issuer scope names to fffleet scopes (`external=internal`, comma separated). |
| `FFFLEET_OIDC_WORKER_ID_PREFIX` | | A `worker` token may also register worker ids that start with this (otherwise the id must equal the token's `sub`). |
| `FFFLEET_OIDC_TOKEN_URL`, `FFFLEET_OIDC_DISPATCH_CLIENT_ID`, `FFFLEET_OIDC_DISPATCH_CLIENT_SECRET`, `FFFLEET_OIDC_DISPATCH_RESOURCE` | | The orchestrator's own login for calling workers that registered with an issuer token (scope `fleet:dispatch`, `FFFLEET_OIDC_DISPATCH_SCOPE` to change it; the resource is the workers' audience). |
| `FFFLEET_HEARTBEAT_TIMEOUT_MS` | `15000` | |
| `FFFLEET_ENROLL_TOKEN` | | Shared secret that admits new tunnel workers (`POST /v1/workers/enroll`). Enrolment is off without it. Treat it as a secret; it grants nothing else. |
| `FFFLEET_TUNNEL_HOST` | | The sshd host tunnel workers connect to. Required with `FFFLEET_ENROLL_TOKEN`. |
| `FFFLEET_TUNNEL_TOKEN` | | Static bearer for the sshd host's helpers (`deploy/tunnel`). It has the `tunnel` scope only, is accepted on `GET /v1/tunnel/authorized-keys` and `GET /v1/tunnel/revoked` only, and must differ from the other tokens (startup refuses otherwise). Without it, in open mode (no token, clients or issuer) the helpers answer 403. Put the same value in the sshd host's `/etc/fffleet/tunnel.env`. |
| `FFFLEET_TUNNEL_SSH_PORT`, `FFFLEET_TUNNEL_USER` | `22`, `fftunnel` | Where and as whom workers connect. |
| `FFFLEET_TUNNEL_BIND` | `127.0.0.1` | Address on the sshd host where each tunnel listens (`permitlisten`). Use the docker bridge address when the orchestrator runs in a container. |
| `FFFLEET_TUNNEL_PORTS` | `7100-7199` | Ports tunnels may use. Each worker id keeps one port. A revoked port is held 10 minutes, then released; the id stays blocked until `tunnels forget`. |
| `FFFLEET_TUNNEL_KEY_TTL` | `7d` | How long a worker's key stays valid without rotation. |
| `FFFLEET_TUNNEL_HOST_KEYS_FILE` | | The sshd host's public keys, one `ssh-…` line each. Workers pin them. Without it workers cannot open a tunnel. |
| `FFFLEET_MAX_QUEUED` | `1000` | Above this, submissions get 503. |
| `FFFLEET_STATE_FILE` | | SQLite file that keeps jobs across restarts (needs Node 22.13 or later; the Docker image has it). Without it a restart forgets the queue. |
| `FFFLEET_ADOPT_GRACE_MS` | `30000` | After a restart, how long a running job waits for its worker to report it before it fails with `ORCHESTRATOR_RESTARTED`. |
| `FFFLEET_CONFIG` | | YAML or JSON file with autoscaling pools (also `--config <file>`). See the [main README](https://github.com/jsilvanus/fffleet#autoscaling). |

Extra routes: `GET /v1/pools` lists the autoscaling pools. `GET /v1/workers` lists the pool. `POST /v1/workers/:id/drain` stops new work going to a worker, for example before you shut it down (both need `admin`). `GET /metrics` is the fleet view for Prometheus, and `GET /v1/sd/prometheus` lists the workers as scrape targets. Logins, scopes and per-app job ownership are described in the [main README](https://github.com/jsilvanus/fffleet#logins-many-apps-one-orchestrator). With neither `FFFLEET_TOKEN` nor a clients file the API is open, and the orchestrator says so at startup.

**Restarts.** Without `FFFLEET_STATE_FILE` the orchestrator keeps jobs in memory and a restart forgets them (workers keep running theirs). With it, jobs are saved as they change and come back after a restart:

- queued jobs go back in the queue, in the same order;
- running batch jobs are picked up again when their worker reports them in its next heartbeat; if it does not within `FFFLEET_ADOPT_GRACE_MS` (or finished while the orchestrator was down), the job fails with `ORCHESTRATOR_RESTARTED` and the client decides whether to submit it again (outputs may be half written, so jobs are not rerun for you);
- stream jobs fail with `ORCHESTRATOR_RESTARTED`, because the client's connection to them is gone;
- finished jobs stay available for status and idempotency, up to the newest 1000.

Keep the file on a volume that survives the container. Use one orchestrator per state file.

See also the [install and use guide](https://github.com/jsilvanus/fffleet/blob/main/docs/getting-started.md), the [architecture](https://github.com/jsilvanus/fffleet/blob/main/docs/architecture.md) and [security notes](https://github.com/jsilvanus/fffleet/blob/main/docs/security.md).

License: EUPL-1.2

## Dashboard

The orchestrator serves a small dashboard at `/ui/` (set `ui: false` in the library options to turn it off). It has no build step and no data of its own: the page asks you to log in with a client that has the `admin` scope, gets a token from `POST /v1/auth/token`, and then polls `GET /v1/workers` and `GET /v1/jobs` once a second. It shows the number of nodes (distinct worker hosts), workers, slots in use, running and queued jobs, the worker kinds (batch, stream) and pools, and the running jobs. Below that, a **Worker tunnels** table lists the tunnel enrolments from `GET /v1/tunnels` (worker id, port, status connected/offline/revoked, key expiry, key fingerprint) with a Revoke button. Revoking is two clicks and calls `POST /v1/tunnels/{id}/revoke`, which drops the worker from the pool as `WORKER_REVOKED`. Key rotation is not on the page: `rotate-key` needs the worker's own secret, not an admin token. The token is kept in `sessionStorage` only, so it ends with the tab.

## Placement rules

Callers need not set `workerPreference` on every job: the config file's `placement` list orders workers by job `type`,
`kind`, `class` or required capability (first matching rule wins; `others: true` lets unlisted workers serve after the
listed ones; a job's own `workerPreference` overrides). Deployment configs live in the piecosystem repository (`deploy/fleet-pi/`).

## Dashboard behind a path prefix

The dashboard (`/ui/`) calls the API relative to its own location, and its `/ui` redirect is relative. A reverse proxy can therefore serve the orchestrator under a prefix that it strips, for example `https://example.org/fleet/` to `http://orchestrator:5000/`: the page is `/fleet/ui/`, the API is `/fleet/v1/` and no setting is needed. The proxy must forward the whole prefixed tree, `/v1/` included.
