---
"fffleet-orchestrator": patch
"fffleet-worker": patch
---

Worker tunnel fixes from review:

- The enrolment token can no longer take over an existing worker id, re-enrol a revoked one, or enrol an id that is in use. A revoked id stays blocked until an operator runs `fffleet-orchestrator tunnels forget <id>` (after the 10-minute port hold). A key cannot be enrolled for two workers.
- The sshd helpers get a static `FFFLEET_TUNNEL_TOKEN` with the `tunnel` scope only, accepted on the two helper endpoints only. Without it, open mode no longer serves the helper data.
- The sshd kit disables stream-local, local and tun forwarding, and the reaper matches sshd session names and owners exactly.
- The worker clamps its key rotation timer for long key lifetimes, explains a 401 on registration, and warns about plain http to a public host.
