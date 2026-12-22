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

## Dashboard login (OIDC)

Optional. Set `FFFLEET_LOGIN_OIDC_ISSUER` and the dashboard shows a "Log in with SSO" link next to the client login. The orchestrator runs the authorization code flow with PKCE against any OpenID Connect issuer (discovery at `<issuer>/.well-known/openid-configuration`), checks the ID token (RS256 or EdDSA, `iss`, `aud` = the client id, `exp`, `nonce`), reads the groups claim and mints its own short-lived token. Its scopes are the mapped groups, so a user without a mapped group gets no token.

| Variable | Default | Meaning |
|---|---|---|
| `FFFLEET_LOGIN_OIDC_ISSUER` | | Exact `iss` of the issuer. Setting it turns login on. |
| `FFFLEET_LOGIN_OIDC_CLIENT_ID`, `FFFLEET_LOGIN_OIDC_CLIENT_SECRET` | | Registered client. Required with the issuer. |
| `FFFLEET_LOGIN_OIDC_REDIRECT_URI` | | This orchestrator's callback, e.g. `https://host/fleet/v1/auth/oidc/callback`. Register it with the client. |
| `FFFLEET_LOGIN_OIDC_GROUP_MAP` | | Required. `group=scope` pairs, e.g. `fleet-admins=admin,fleet-viewers=metrics`. Scopes: `jobs`, `metrics`, `admin`, `worker`, `dispatch`, `tunnel`. |
| `FFFLEET_LOGIN_OIDC_UI_URL` | derived from the redirect URI | Where the browser lands after login (the token is in the URL fragment, never sent to the server). |
| `FFFLEET_LOGIN_OIDC_SCOPES` | `openid profile` | Must include `openid`. Add a scope if the issuer puts groups behind one. |
| `FFFLEET_LOGIN_OIDC_GROUPS_CLAIM` | `groups` | ID-token claim holding the groups (an array or a string). |
| `FFFLEET_LOGIN_OIDC_TOKEN_AUTH` | `basic` | `basic` (client_secret_basic) or `post` (client_secret_post). |

Tokens last one hour (`FFFLEET_TOKEN_TTL_SECONDS`); group changes take effect at the next login. Logins that are started and not finished expire after ten minutes.

## Discovery self-registration

Optional. Set `FFFLEET_DISCOVERY_URL` and the orchestrator PUTs its service entry to `<url>/api/v1/discovery/services/<id>` at start and every `FFFLEET_DISCOVERY_REFRESH` (default 30m), authenticating with the OIDC client's credentials (HTTP Basic). Failures are logged and never stop the orchestrator.

| Variable | Meaning |
|---|---|
| `FFFLEET_DISCOVERY_URL` | Catalogue origin. Setting it turns registration on. |
| `FFFLEET_DISCOVERY_SERVICE_ID`, `FFFLEET_DISCOVERY_NAME`, `FFFLEET_DISCOVERY_TYPE`, `FFFLEET_DISCOVERY_VENUE`, `FFFLEET_DISCOVERY_ENDPOINT_URL` | Service entry. Id `[a-z0-9_-]{1,64}`, type and venue `[a-z0-9_-]{1,32}`. |
| `FFFLEET_DISCOVERY_CAPABILITIES` | Comma-separated. Default `job_submit`. |
| `FFFLEET_DISCOVERY_CLIENT_ID`, `FFFLEET_DISCOVERY_CLIENT_SECRET` | Default: the OIDC login client. |
| `FFFLEET_DISCOVERY_REFRESH` | Refresh interval, e.g. `30m`. |

The catalogue must allow the client to self-register: its client metadata needs `allow_discovery_registration: true`. Without it the catalogue answers 403.

## Peer federation

Optional. When this orchestrator cannot place a job now (no worker with a free slot and the needed capabilities), it relays the job once to a peer orchestrator that reports room for it, and mirrors the peer's state until the job ends. A peer takes a relayed job only if it fits now; it never queues one. A job that no peer takes stays queued here.

| Variable | Meaning |
|---|---|
| `FFFLEET_PEER_ID` | This orchestrator's id, `[a-z0-9_.-]{1,64}`. Setting it turns federation on. |
| `FFFLEET_PEERS` | JSON list of static peers: `[{"id":"...","url":"https://...","token":"..."}]`. |
| `FFFLEET_PEER_DISCOVERY_URL` | A service catalogue to find peers in (`GET <url>/api/v1/discovery?type=...`). |
| `FFFLEET_PEER_TYPE`, `FFFLEET_PEER_ENVIRONMENT` | Catalogue filters. Type defaults to `fleet`. |
| `FFFLEET_PEER_TOKEN` | Bearer token for discovered peers (the catalogue holds no secrets). Without it, discovered peers refuse and jobs stay here. |
| `FFFLEET_PEER_TOKEN_URL`, `FFFLEET_PEER_CLIENT_ID`, `FFFLEET_PEER_CLIENT_SECRET` | Tunnus client-credentials for peer calls. A token is minted per peer, for its `audience` (default: its URL), with scope `fleet:submit` (`FFFLEET_PEER_SCOPE` overrides). Peers without a static token use this. |

Peers are asked for `GET /v1/capabilities` (cached 60 s; 10 s after a failure). A relayed job carries `x-fffleet-via` listing the orchestrators it passed through; a job that already passed through a peer is refused with `PEER_LOOP`, so a job is relayed at most once. Cancel goes to the peer holding the job. Relayed jobs are not resumed after this orchestrator restarts: they are marked failed when the peer is lost or unreachable for two minutes.

## Placement rules

Callers need not set `workerPreference` on every job: the config file's `placement` list orders workers by job `type`,
`kind`, `class` or required capability (first matching rule wins; `others: true` lets unlisted workers serve after the
listed ones; a job's own `workerPreference` overrides). Deployment configs live in the piecosystem repository (`deploy/fleet-pi/`).

## Dashboard behind a path prefix

The dashboard (`/ui/`) calls the API relative to its own location, and its `/ui` redirect is relative. A reverse proxy can therefore serve the orchestrator under a prefix that it strips, for example `https://example.org/fleet/` to `http://orchestrator:5000/`: the page is `/fleet/ui/`, the API is `/fleet/v1/` and no setting is needed. The proxy must forward the whole prefixed tree, `/v1/` included.
