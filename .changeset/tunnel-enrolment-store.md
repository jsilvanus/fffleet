---
"fffleet-orchestrator": patch
"fffleet": patch
"fffleet-worker": patch
---

Add the tunnel enrolment store to the orchestrator (per-worker secrets, SSH keys with expiry and grace, one port per worker, revocation). Nothing is exposed over HTTP yet; the enrolment endpoints follow.
