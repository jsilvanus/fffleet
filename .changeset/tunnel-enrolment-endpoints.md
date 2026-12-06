---
"fffleet-orchestrator": minor
"fffleet": minor
---

Worker tunnels, part 2: `POST /v1/workers/enroll` and `POST /v1/workers/:id/rotate-key` let a worker behind NAT enrol with a shared enrol token and get its own secret, port and SSH key parameters. Tunnel workers register with their own secret and are called at the URL the orchestrator assigned. New `admin` endpoints list and revoke tunnel enrolments; new `tunnel` scope for the sshd helper endpoints. The `fffleet` package adds the `tunnel` scope to its types.
