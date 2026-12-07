# Running fffleet in production

One orchestrator, a pool of workers, apps that submit jobs. This page puts the settings from the READMEs in the order you need them. Every variable is described in the README of the package it belongs to.

## Shape of a deployment

```
apps ──(TLS, token)──▶ orchestrator ──(private network, worker token)──▶ workers ──▶ S3 / shared mount
                            │
                       /data volume: signing key, clients file, job state
```

- **One orchestrator per fleet.** It is the only place that holds the queue. Run a second one only as a cold standby on the same `/data`, never both at once.
- **One worker per machine**, sized with `slots`. More workers on one machine only to isolate jobs from each other.
- **Workers on a private network.** The orchestrator reaches them with the worker token, which grants admin on a worker.
- **The orchestrator behind TLS** (a reverse proxy) when apps or Prometheus reach it over anything you do not control. Tokens and secrets travel in headers.

## Step by step

1. **Secrets.** Choose a worker token (`FFFLEET_WORKER_TOKEN`) and keep it out of the apps. Apps get their own logins, not a shared secret.
2. **Persistent files.** Mount a volume at `/data` (the image creates it for the `node` user) and set:
   ```sh
   FFFLEET_SIGNING_KEY_FILE=/data/signing.pem   # created on first start; tokens survive restarts
   FFFLEET_CLIENTS_FILE=/data/clients.json      # the apps that may log in
   FFFLEET_STATE_FILE=/data/state.db            # queued and running jobs survive restarts (Node 22.13+; the image has it)
   ```
   The signing key also lets workers the autoscaler started before a restart rejoin. Back up `/data`: the key and the clients file are the only state that cannot be recreated.
3. **Add each app.** `npx fffleet-orchestrator add-client video-app --scope jobs` prints the secret once. Add a `metrics` client for Prometheus. Remove an app by deleting it from the clients file; its tokens stop working within a second.
4. **Start workers.** Set `FFFLEET_ORCHESTRATOR_URL`, `FFFLEET_WORKER_TOKEN`, a stable `FFFLEET_WORKER_ID`, `FFFLEET_ADVERTISE_URL` (how the orchestrator reaches the worker) and slots. `FFFLEET_CAPABILITIES=mount:/media` marks workers that share a mount, so jobs that need it `requires` it.
5. **Storage.** Give workers S3 credentials (`AWS_*`, `FFFLEET_S3_ENDPOINT` for S3-compatible stores) and use `s3://` inputs and outputs, so no worker needs the others' disks. Set `FFFLEET_CACHE_DIR` on workers that read the same large sources repeatedly.
6. **Autoscaling (optional).** Point `FFFLEET_CONFIG` at a pools file (see the README). Free capacity first, paid capacity last. Set `autoscale.joinSecret` or keep the signing key, and make the orchestrator reachable at `publicUrl` from new workers.
7. **Watch it.** Scrape the orchestrator and use `/v1/sd/prometheus` for the workers (README, "Metrics"). Alerts worth having:
   - `fffleet_queue_length` above zero for longer than a job should wait;
   - `increase(fffleet_workers_lost_total[10m]) > 0`;
   - `increase(fffleet_jobs_finished_total{state="failed"}[10m])` by `code`;
   - `up == 0` for a worker, and free work-directory space on workers.

## Restarts and upgrades

**Orchestrator restart.** With `FFFLEET_STATE_FILE` set:

| Job | After the restart |
|---|---|
| Queued | Back in the queue, same order and priority. |
| Running batch | Picked up again when its worker reports it in a heartbeat. If the worker does not within `FFFLEET_ADOPT_GRACE_MS` (30 s), the job fails with `ORCHESTRATOR_RESTARTED` and the app decides whether to submit it again. |
| Running stream | Fails with `ORCHESTRATOR_RESTARTED`: the app's connection to it is gone. |
| Finished | Kept for status and idempotency (the newest 1000). |

Without a state file the orchestrator forgets all of them; workers keep running theirs, but nobody is following them.

**Worker restart.** Its running jobs fail with `WORKER_LOST` once the orchestrator sees the heartbeat without them. Drain first for planned work: `POST /v1/workers/<id>/drain` (admin) stops new jobs going there; restart when its slots are empty.

**Upgrading.** The three packages are one version. Upgrade workers and orchestrator together (the contract is versioned, `v1`, and does not change inside a major version), apps whenever. See [upgrading.md](upgrading.md) for what changed between versions. A state file written by a newer version is refused rather than misread.

## Tunnel workers (a worker the orchestrator cannot call)

Use a tunnel for a worker the orchestrator cannot reach directly: a machine behind NAT on a LAN, or a GPU host at someone's desk. Workers on a private network do not need one; give them `FFFLEET_ADVERTISE_URL` as above.

> **Status: design and kit.** The server-side kit is in [`deploy/tunnel/`](../deploy/tunnel/README.md): the sshd drop-in, the key helper, the revocation reaper and a check script. It has not been run on a real host yet. The enrolment endpoints and the worker's tunnel client are built in the tunnel phases; this section describes the intended operation, and the parts that are not yet in the release are marked.

How it works, in brief: each worker holds its own ed25519 key and a per-worker secret. It enrols once with a shared enrolment token and gets a port from `FFFLEET_TUNNEL_PORTS` (default `7100-7199`). It then keeps an `ssh -R` forward open to the sshd host, and the orchestrator dispatches to that port. Full threat notes are in [security.md](security.md#tunnel-workers).

### Setting one up

1. **sshd host.** Follow [`deploy/tunnel/README.md`](../deploy/tunnel/README.md): create the `fftunnel` and `fffleet-keys` accounts, install the helper and reaper, write `/etc/fffleet/tunnel.env` with a token that has the `tunnel` scope only, install the sshd drop-in and run `sshd -t` before reloading.
2. **Orchestrator.** Set `FFFLEET_TUNNEL_PORTS` if the default range is taken, and `FFFLEET_TUNNEL_BIND` to the address the sshd host listens on for forwards (loopback by default). Keep the enrolment token out of apps.
3. **Worker.** Set `FFFLEET_ORCHESTRATOR_URL`, `FFFLEET_ENROLL_TOKEN`, `FFFLEET_TUNNEL=auto` and `FFFLEET_STATE_DIR` (0700; it holds the key and the secret). Do not set `FFFLEET_ADVERTISE_URL`: the orchestrator uses the address it stored at enrolment. Start the worker; it enrols on first start.
4. **Check.** `deploy/tunnel/test-tunnel.sh <sshd-host> <port> <key>` from a machine with the worker's key, then `ss -tlnp` on the sshd host. Run one small job with `requires` set to a capability only the tunnel worker has.

### Rotating keys

A worker rotates its key at half the key lifetime (`FFFLEET_TUNNEL_KEY_TTL`, default 7 days). Rotation is automatic and needs nothing from you. The old key keeps working for 5 minutes so the switch does not drop a job. To replace a key you do not trust, revoke the worker and enrol it again with the enrolment token.

To rotate the **enrolment token** (new enrolments only; existing workers keep working), set a new `FFFLEET_ENROLL_TOKEN` on the orchestrator and restart it, and update it on the workers you enrol next.

### Revoking a worker

`fffleet-orchestrator tunnels revoke <id>` (or `POST /v1/tunnels/<id>/revoke` with an `admin` token). The enrolment is revoked, its keys stop being issued, its worker is dropped (its jobs fail with `WORKER_REVOKED`), and the reaper ends the live forward within about 10 seconds. The worker gets 401 on registration. Revocation does not touch other workers' keys or ports.

A revoked id stays blocked: the enrolment token refuses it with 409 `WORKER_ENROLLED`, even with the same key. The port is held for 10 minutes after the revocation, so the reaper can end the live session, and then it is released. The row stays as a tombstone until you forget it.

To enrol a revoked worker again (for example one that lost its state directory), do these steps in order:

1. `fffleet-orchestrator tunnels revoke <id>` (skip it if the worker is already revoked).
2. Wait until the 10-minute hold is over. `tunnels forget` refuses before then (409 `REVOKE_HOLD`, with the seconds left).
3. `fffleet-orchestrator tunnels forget <id>` (`POST /v1/tunnels/<id>/forget`, `admin` scope). It refuses an enrolment that is not revoked (409 `WORKER_NOT_REVOKED`).
4. On the worker, remove `FFFLEET_STATE_DIR/tunnel.json` and start it with `FFFLEET_ENROLL_TOKEN` again.

A key already enrolled for another worker is refused too (409 `KEY_IN_USE`), so one key never gets two ports. An enrol-token request also gets 409 `WORKER_ID_IN_USE` for an id that is a live non-tunnel worker or one the autoscaler runs.

### Recovery

- **Worker offline, key expired.** Rotation does not need the SSH key: the worker authenticates to the orchestrator with its per-worker secret, so it recovers on its own once it can reach the orchestrator.
- **Orchestrator restarted.** Enrolments are in the state file (`FFFLEET_STATE_FILE`); without it, every tunnel worker must enrol again.
- **sshd host reinstalled.** Reinstall the kit and `/etc/fffleet/tunnel.env`; no worker needs changing if the orchestrator's address is the same.
- **Port collision.** The orchestrator allocates ports from its range and never reuses a port for a live enrolment. If another service holds a port in the range, move the range with `FFFLEET_TUNNEL_PORTS`; workers pick up the new port on their next enrolment or rotation.

### Limits

- A tunnel worker is reachable only through the sshd host, so the orchestrator must run where its tunnel listeners are reachable (see `FFFLEET_TUNNEL_BIND`). Until metrics are proxied, Prometheus must also run on that host or reach the worker's metrics through the orchestrator.
- Jobs on a tunnel worker are only as trusted as that worker. Use `placement` or `requires` so that jobs from untrusted apps stay on machines you control.

## When something is wrong

| You see | Usually |
|---|---|
| Job stays `queued` | No worker has a free slot in the job's class, the right `kind`, or every capability in `requires` (`GET /v1/workers`, `GET /v1/capabilities`). An `s3://` job needs a worker with S3 credentials. |
| `WORKER_LOST` | The worker missed its heartbeats (`FFFLEET_HEARTBEAT_TIMEOUT_MS`, 15 s), restarted, or lost the job. Check the worker's logs and the network between the two. |
| `DISPATCH_REJECTED` | The worker refused the spec (unknown job type, unsupported scheme, kind not accepted). The message says why. |
| `FFMPEG_EXIT` | ffmpeg itself failed. `stderrTail` on the job has its last lines. Running jobs show the newest lines as they appear (`job.on('stderr', ...)`, `stderrTail` in the snapshot), which helps with stream jobs that never exit. |
| `INPUT_FAILED`, `UPLOAD_FAILED`, `OUTPUT_MISSING` | Staging: the URL, credentials or disk space. |
| `ORCHESTRATOR_RESTARTED` | The orchestrator restarted while the job ran (see above). |
| `401` from apps | The token expired and the app does not log in again, the client was removed, or the signing key changed (no `FFFLEET_SIGNING_KEY_FILE`). |
| Workers started by the autoscaler cannot rejoin after a restart | No stable signing key or `autoscale.joinSecret`. |
| `a state file needs node:sqlite` | Node older than 22.13. Use the Docker image or upgrade Node. |

The orchestrator logs one line per join, loss, dispatch failure and restore, so start with its output.

## Autoscaled tunnel workers (`tunnel: true` on a pool)

A pool that cannot be reached over the Hetzner private network (or any pool whose instances sit behind NAT) can start its workers as tunnel workers. Add `tunnel: true` to the pool and set `FFFLEET_TUNNEL_HOST` (plus `FFFLEET_TUNNEL_HOST_KEYS_FILE` in production) on the orchestrator. Pools without it are unchanged.

- The instance receives its **join secret** (`FFFLEET_ENROLL_JOIN`), derived from the orchestrator's join key and the worker id, and `FFFLEET_TUNNEL=auto`. It enrols with that secret, so no enrol token and no private key enter cloud-init or the provider's user data. The worker keeps its key and secret in `FFFLEET_STATE_DIR` (default `/var/lib/fffleet` in the image).
- The join secret enrols only while its instance is alive, and only for tunnel pools. After a restart the worker still has its saved secret, so it does not need the join secret again.
- When the autoscaler removes the instance, its enrolment is **revoked** at once: its key stops working and the reaper ends any live session. The port stays reserved for 10 minutes and is then released, so autoscaled churn does not use up `FFFLEET_TUNNEL_PORTS`. The revoked row stays as a tombstone (autoscaled ids are never reused, so these rows are harmless); forget them with `tunnels forget` if the list gets long.
- Workers need `ssh` and `ssh-keygen` (the worker image installs `openssh-client`).

```yaml
pools:
  - name: burst
    provider: hetzner
    tunnel: true
    max: 2
```

## Worker tunnels from the command line

For workers behind NAT (see the tunnel settings in the orchestrator README). Run these where the orchestrator is reachable, with an admin credential in the environment (`FFFLEET_ADMIN_TOKEN`, or `FFFLEET_ADMIN_CLIENT_ID` and `FFFLEET_ADMIN_CLIENT_SECRET`):

```bash
fffleet-orchestrator tunnels list --url https://fleet.example.org   # id, port, connected, key expiry, revoked
fffleet-orchestrator tunnels revoke pi-1 --url https://fleet.example.org   # drops the worker; its jobs fail with WORKER_REVOKED
fffleet-orchestrator tunnels forget pi-1 --url https://fleet.example.org   # after the 10-minute hold: frees the id so it can enrol again
fffleet-orchestrator tunnels enroll-token   # a new FFFLEET_ENROLL_TOKEN value; set it and restart
```

`enroll-token` does not store the token. Changing `FFFLEET_ENROLL_TOKEN` only affects new enrolments; enrolled workers keep their own secrets.

## Backup and restore of the orchestrator's state

`fffleet-orchestrator backup <dir> [--with-signing-key]` writes a new directory with a consistent copy of the state file (`state.sqlite`: the jobs and the tunnel enrolments), the clients file (`clients.json`, secrets hashed), and a `manifest.json` with checksums. A backup is safe while the orchestrator runs. The signing key is copied only with `--with-signing-key`, because it signs every token and the admin-token key is the most sensitive file here.

`fffleet-orchestrator restore <dir> [--with-signing-key] [--force]` puts a backup back. Stop the orchestrator first. It checks every checksum and the SQLite integrity before it replaces anything, refuses to replace an existing file without `--force`, and removes stale `-wal` and `-shm` files beside the state file. Paths come from `FFFLEET_STATE_FILE`, `FFFLEET_CLIENTS_FILE` and `FFFLEET_SIGNING_KEY_FILE`.

Suggested routine: a nightly `backup` into a fresh dated directory, copied to S3 (encrypt it, or keep the bucket private), and a periodic test restore into a scratch directory. Keep the signing key in the secret store (sops, for the riksunsrk deployment), not in the backup bucket, unless you accept that whoever reads the bucket can mint tokens.

What losing each part costs:

- **Signing key lost or not restored.** Every token stops working. Apps and workers that log in get new tokens on their next request (the client libraries refresh automatically; apps with a static token must be given a new one). A restored orchestrator with no key file makes a new key at start, so the same happens.
- **Clients file lost.** Apps cannot log in until each is re-added with `add-client`, which prints a new secret.
- **State file lost.** Queued and running jobs are gone and the callers see `WORKER_LOST` or unknown job ids. Tunnel enrolments are gone too: each tunnel worker must enrol again with an enrolment token. Workers on a static token simply re-register.

With `--with-signing-key` the restored orchestrator accepts the tokens issued before the backup was taken. Tokens issued after the backup are not in it and must be issued again.
