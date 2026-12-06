---
"fffleet-orchestrator": minor
---

Metrics of tunnel workers are reachable through the orchestrator: `GET /v1/workers/<id>/metrics` (`metrics` scope), and the Prometheus service-discovery list points tunnel workers at it. Other workers are unchanged.
