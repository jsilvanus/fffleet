---
"fffleet": minor
"fffleet-worker": minor
---

Failover lists. `createFleet({ url })` and `FFFLEET_ORCHESTRATOR_URL` accept an ordered list of orchestrators (primary first). A job goes to the first that answers. A worker registers with one orchestrator at a time, moves to the next after `FFFLEET_FAILOVER_AFTER` missed heartbeats (default 3), and goes back to the primary once it has answered for `FFFLEET_RETURN_AFTER_MS` (default 60000). Tunnel enrolment still uses the first URL only.
