# Plan: tokens from an external OIDC issuer (service tokens) for the orchestrator and workers

Status: **E1 to E5 built** (opt-in `FFFLEET_OIDC_*`, see the README "External issuer"); E6 is operator work. Written 2026-11-30. Contract v1 does not change; everything here is additive and opt-in.

## Why

Today an fffleet deployment has three kinds of credential, all issued and stored by fffleet itself:

| Credential | Used by | Weakness for a multi-app, multi-host setup |
|---|---|---|
| App login (`add-client`, scopes `jobs`/`metrics`/`admin`, own Ed25519 JWTs, 1 h) | apps that submit jobs | A second place to create, rotate and revoke app secrets. `add-client` is a local file operation (known limitation 7). |
| `FFFLEET_WORKER_TOKEN` | orchestrator and workers (registration, and orchestrator calling workers) | One shared secret that is *admin on workers*. Every static worker holds it; a leaked copy lets anyone register a worker and receive job specs. |
| Per-worker join secret (HMAC of worker id, autoscaled workers) | workers the orchestrator started | Good design, but derived from the signing key bytes unless `autoscale.joinSecret` is set (limitation 8). |

The operator already runs an identity provider that issues short-lived, scoped, revocable service tokens (OAuth2 client credentials, RS256, JWKS, 10 minute lifetime, `aud` and `scope` per client). The goal is that **one place** (that issuer) decides which service may submit jobs, which may run them and which may administer the fleet, while fffleet stays generic and keeps working without it.

## Non-goals

- No dependency on any particular issuer. fffleet gets a generic "external OIDC issuer" setting; nothing product-specific goes in this repository.
- No change to the job contract, scopes semantics inside the job API, or owner isolation.
- Not replacing the static token (kept as the operator's break-glass) or the local `add-client` flow (kept for installs without an issuer).
- No people-facing login. The dashboard keeps using a token the operator pastes.

## Current auth, verified in the code (2026-11-30)

- `packages/fffleet/src/auth.js`: scopes `jobs`, `metrics`, `admin` (`admin` implies the others); `createTokenSigner`/`createTokenVerifier` are **EdDSA only**; `createRemoteKeySet(url)` fetches an Ed25519 JWK Set (`kty OKP`, `crv Ed25519` only) and refetches on unknown `kid` at most every 30 s; `createAuthenticator` accepts the static token, else a verified JWT whose `sub` is still in the clients file (`isActive`); `createTokenProvider` does client credentials against `<url>/v1/auth/token` and refreshes at 80% of lifetime.
- `http-api.js`: every route except `/v1/health` needs a principal; job routes need `jobs`, `/metrics` needs `metrics`; a non-admin sees only jobs whose `owner === sub`.
- Orchestrator (`orchestrator.js`): own signer and clients file; `POST /v1/workers/register` accepts `FFFLEET_WORKER_TOKEN` or the join secret of an autoscaled instance (`autoscaler.acceptsJoin`); it stores the bearer a worker registered with and **calls the worker with that same bearer** (`worker.token ?? workerToken`).
- Worker (`worker.js`): accepts a static token, or tokens from the orchestrator's `/v1/auth/keys` (`keysUrl`); registers with `orchestratorToken` (static, read once from env).

Two consequences matter for the design: (1) a token that expires in minutes cannot be the thing the orchestrator replays when it calls a worker, and (2) a worker's registration credential is currently read once, so heartbeats would need to fetch a fresh token.

## Roles and scopes

Four roles, mapped to scope names the issuer grants. The names below are what fffleet understands; the operator maps them in configuration so an issuer's own naming can differ.

| Role | fffleet scope | External scope (proposed) | What it can do | Typical holder |
|---|---|---|---|---|
| Submitter | `jobs` | `fleet:submit` | submit, read, follow, cancel **its own** jobs | apps, a transcription relay, scheduled jobs |
| Worker | `worker` (new) | `fleet:work` | `POST /v1/workers/register` and heartbeat, nothing else | operator-PC workers, other static workers |
| Dispatcher | `dispatch` (new) | `fleet:dispatch` | call a worker's job API (start, stdin, stdout, cancel) | the orchestrator only |
| Operator | `admin` | `fleet:admin` | everything, all owners | operators, never apps |
| Scraper | `metrics` | `fleet:metrics` | `/metrics`, service discovery | Prometheus |

`worker` and `dispatch` are new internal scopes. `admin` still implies `jobs`, `metrics`, `worker` and `dispatch` for the static token and local logins, so existing setups behave exactly as before. A `jobs`-only token can never register a worker, and a `worker` token can never submit a job: that is the point of splitting what the shared worker token does today.

## Design

### 1. Verify external tokens (orchestrator and worker)

New generic settings (env names proposed; YAML equivalents in `fffleet.example.yaml`):

| Setting | Meaning |
|---|---|
| `FFFLEET_OIDC_ISSUER` | expected `iss` |
| `FFFLEET_OIDC_JWKS_URL` | where to fetch public keys |
| `FFFLEET_OIDC_AUDIENCE` | expected `aud` (one value per surface, see below) |
| `FFFLEET_OIDC_SCOPES` | optional map `external=internal`, default `fleet:submit=jobs,fleet:work=worker,fleet:dispatch=dispatch,fleet:admin=admin,fleet:metrics=metrics` |

Implementation, still zero dependencies:

- Extend the verifier to accept **RS256** next to EdDSA (`createPublicKey({ key: jwk, format: 'jwk' })` and `verify('RSA-SHA256', ...)` from `node:crypto`). Keep the algorithm allow-list explicit (`EdDSA`, `RS256`); never accept `none` or HMAC algorithms.
- Extend `createRemoteKeySet` to import RSA JWKs and to respect the same refetch limit on an unknown `kid`. Keep serving cached keys when the issuer is briefly down (stale-if-error, bounded, for example 1 h) so a short issuer outage does not stop job dispatch.
- Check `iss`, `aud` (string or array), `exp` with the existing 30 s leeway, and require a `scope` claim. Ignore unmapped scopes.
- The authenticator tries, in order: static token, own-issuer JWT (current behaviour), external JWT. The kind is chosen by reading `iss` from the unverified payload only to pick *which verifier to run*; nothing is trusted before a signature check.
- `sub` becomes the principal and the job owner, exactly as `sub` of a local login does today.
- No `isActive` lookup for external tokens: revocation is the token lifetime (10 minutes at the issuer today) plus removing the client at the issuer. Say so in `docs/security.md`.

Separate audiences are recommended: the orchestrator's job API and registration accept `aud = <orchestrator resource>`; a worker's job API accepts `aud = <worker resource>` (see 3). A token minted for one surface is then useless on the other.

### 2. Submitters (apps, schedulers, a transcription relay)

The submitter side needs very little:

- `createTokenProvider` gains `tokenUrl` (default stays `<url>/v1/auth/token`) and an optional `resource` (RFC 8707, sent as the `resource` form field) next to `scope`. Everything else (80% refresh, one forced refresh on 401, Basic or body credentials) is already there.
- Client env: `FFFLEET_TOKEN_URL`, `FFFLEET_TOKEN_RESOURCE`, with the existing `FFFLEET_CLIENT_ID`/`FFFLEET_CLIENT_SECRET`. An app that today uses an fffleet login only changes those variables.
- Owner continuity: `sub` is the client id and is used unchanged as `owner`, so an app that moves from an fffleet login to an issuer client with the **same id** still sees its jobs. At startup, if the clients file and the issuer config could both produce the same id, log a warning (a local client and an external client with one id would share jobs).

### 3. Workers: join, and being called

Split the two directions that the shared worker token mixes today.

**Worker to orchestrator (registration, heartbeat).** A worker with `fleet:work` credentials fetches a token with its own token provider and sends it as the bearer on every registration and heartbeat (change `orchestratorToken` from a string to "string or provider"). The orchestrator accepts it on `/v1/workers/register` when the token has scope `worker`. The worker id must match `sub` or a configured prefix (`FFFLEET_OIDC_WORKER_ID_PREFIX`), so one stolen worker client cannot register as another worker or overwrite its slots.

**Orchestrator to worker (dispatch).** The orchestrator no longer replays what the worker sent. It holds its own client credentials (one issuer client, scope `fleet:dispatch`, audience = the worker resource) and mints a token per call batch, cached until 80% of its life. Workers verify `aud = worker resource` and scope `dispatch`. A worker that registered with a token therefore never receives a credential that is valid elsewhere, and the orchestrator never stores a worker's credential. Workers keep accepting the static token and join secrets, so mixed fleets work.

**Autoscaled workers (Hetzner burst).** Keep the existing per-worker join secret. Machine-created, short-lived VMs should not carry a long-lived issuer client secret: it would sit in cloud-init `user_data` (readable with the cloud project token and from the metadata service, see `docs/security.md`). The join secret is already per worker, revocable by deleting the instance, and never grants anything but joining as that id. Required follow-up: make `autoscale.joinSecret` mandatory when external tokens are enabled, so the join secret no longer derives from the signing key (limitation 8). Workers joining from outside the LAN (a burst VM on a public IP) additionally need the Hetzner firewall rule to the orchestrator and the worker port only open to the orchestrator, as today.

**Static workers on other hosts** (the operator PC's Docker workers, any future always-on box) are the case for `fleet:work`: one issuer client per host, so a lost laptop is revoked by deleting one client instead of rotating the shared worker token on every worker.

### 4. How this fits the transcription provider design

The relay's transcription capability has providers (`tunnel` now; `fffleet` and `http` later). With this plan the `fffleet` provider is an ordinary submitter:

```
consumer app --(stt:use, audience = relay)--> relay --(fleet:submit, audience = orchestrator)--> orchestrator --(dispatch)--> worker
```

- Consumers never hold a fleet credential and never learn the provider. The relay holds one issuer client with only `fleet:submit`; every transcription job is owned by that client in the fleet. Per-consumer ownership and quotas stay in the relay (the fleet has no per-owner quotas; see open questions).
- The worker runs a transcription executor (a custom job type loaded through `FFFLEET_EXECUTORS`) that fetches the audio from the presigned `source_url` and returns the result inline (the inline-results plan: 8 MiB cap, no storage round trip). The fleet therefore needs no object-store credential for transcripts, and the audio URL is the only secret in the job spec. Use short-lived presigned URLs: specs are persisted in the orchestrator state (limitation 6).
- Placement: pools and workers advertise a capability (for example `gpu` or the executor's type), and the relay's specs `require` it, so a CPU-only burst worker never receives a transcription job. A GPU burst pool is a provider decision, not a consumer decision.
- Live captions keep priority on the shared GPU host: that rule stays in the relay for the `tunnel` provider; a burst fleet is never blocked by it.

### 5. What changes outside fffleet (for the plan's completeness, not part of this repository)

- The issuer must be able to grant `fleet:*` scopes to service clients and to bind them to the right audiences. If its service-scope list is a fixed allow-list, the new scope names are a small change there.
- Client records (deploy work, secrets in the deploy side's secret store): one client per submitter (minimum scope `fleet:submit`, audience = orchestrator), one per static worker host (`fleet:work`), one for the orchestrator (`fleet:dispatch`, audience = workers), one for Prometheus (`fleet:metrics`).

## Security notes

- Algorithm and audience checks are the whole defence against token confusion; test them (wrong `aud`, wrong `iss`, `alg: none`, HS256 signed with the public key bytes, expired, unmapped scope, `jobs` token on register, `worker` token on submit).
- The 10 minute lifetime is the revocation mechanism for external tokens. If that is too slow for `admin`, keep admin on the static token and the local login only.
- Never log tokens or client secrets; scrub `Authorization` in error paths (existing behaviour).
- Rate limiting at the issuer's token endpoint, not in fffleet. The existing limitation 4 stays for the local login.
- The static token and `FFFLEET_WORKER_TOKEN` remain valid until the operator removes them; the plan ends with removing them from the production deployment, not from the code.

## Phases

| # | Work | Verified by |
|---|---|---|
| E1 | RS256 in the verifier, RSA JWKS, `iss`/`aud`/scope mapping, `createAuthenticator` tries external tokens; orchestrator and worker settings | unit tests with a fake issuer (JWKS server, RS256 tokens, key rotation, issuer down with warm cache), all negative cases above |
| E2 | `worker` and `dispatch` scopes; registration with a token provider and id-must-match-`sub`; orchestrator mints dispatch tokens; workers verify audience and scope | e2e: orchestrator + two workers, one joined with the old worker token, one with an external token; a `jobs` token cannot register |
| E3 | `tokenUrl`/`resource` in `createTokenProvider`, env wiring, `index.d.ts`/`server.d.ts` | client tests, README "The job contract" untouched |
| E4 | Docs: `docs/security.md` (new table rows, revocation note), `docs/operations.md`, `fffleet.example.yaml`; changeset (minor, fixed group) | review |
| E5 | `autoscale.joinSecret` required when external tokens are on; warning on id collisions | config tests |
| E6 | Operator work outside this repo: scopes and client records at the issuer, then switch consumers one at a time (the transcription relay first, then apps that already log in to the fleet), then remove the shared worker token from production | a real run on the Windows stack, then the Hetzner burst test |

E1 to E5 are one reviewable PR series, small enough to ship as one minor release. E6 is deployment and needs the operator.

## Open questions for Juha

1. **Orchestrator to worker:** is minting a token per call (orchestrator holds one `fleet:dispatch` client) acceptable, or should that private link keep a shared secret because it never leaves the LAN or the cloud firewall? The shared secret is simpler; the token removes the "admin on workers" secret from every worker.
2. **Autoscaled burst workers:** keep per-worker join secrets (recommended, no long-lived issuer secret in `user_data`), or give each VM an issuer client created at boot?
3. **Workers behind NAT:** the orchestrator dials workers, so a worker that cannot accept inbound connections (a laptop on another network) cannot join. Should a pull mode (worker polls the orchestrator for work) be planned separately? This plan does not need it for the LAN and Hetzner cases.
4. **Audiences:** one resource for the whole fleet or two (orchestrator, workers)? Two is recommended and assumed above.
5. **Owner naming:** keep `owner = sub` with no prefix (migration keeps job visibility, collisions only warned) or prefix external owners (`oidc:saarnavideo`) and lose visibility of old jobs on migration?
6. **Revocation speed:** is a 10 minute token lifetime acceptable for submitters and workers, with admin staying on the static token?
7. **Quotas:** should the fleet get per-owner limits (active jobs per `sub`), or does each front (the relay) own its consumers' limits? Today only the relay does.
8. **Where the issuer-specific part is documented:** this repository must stay generic. Scope names and client records for our issuer belong in its own repository or the deploy side; confirm that is where you want them.

## Decisions (2026-11-30)

- Workers behind NAT: a pull mode (worker polls the orchestrator for work) is planned separately; not part of E1 to E5.
- Owner naming: `owner = sub`, no prefix; collisions only warned.
- Token lifetime: 10 minutes is acceptable for submitters and workers; admin stays on the static token and the local login.
- Issuer-specific scope names and client records are documented outside this repository.
- Orchestrator to worker: the orchestrator mints its own dispatch tokens (option A).
- Autoscaled burst workers keep per-worker join secrets.
