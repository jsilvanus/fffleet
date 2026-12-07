---
"fffleet-orchestrator": patch
---

The dashboard works behind a reverse proxy that serves the orchestrator under a path prefix. Its API calls and its `/ui` redirect are relative, so no setting is needed.
