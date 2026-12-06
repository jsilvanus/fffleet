---
"fffleet-orchestrator": minor
"fffleet-worker": minor
---

Worker tunnels, part 6: a pool can set `tunnel: true`. Its instances enrol with their join secret instead of the shared enrol token, so no key or token is put in cloud-init, and the enrolment is revoked when the instance is removed. Revoked tunnel ports are released after 10 minutes so autoscaled churn does not exhaust the tunnel port range. The worker image now includes `openssh-client`.
