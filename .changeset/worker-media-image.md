---
"fffleet": minor
"fffleet-worker": minor
"fffleet-orchestrator": minor
"fffleet-executors": minor
---

Media worker image (P12): `docker/worker.Dockerfile` has two build targets. `lean` (the default, `fffleet-worker`) is unchanged. `media` (`fffleet-worker-media`) adds `fffleet-executors` with sharp and poppler-utils, and sets `FFFLEET_EXECUTORS=fffleet-executors`. Both are published on release. CI smoke-tests the media image with a real image job, and checks that the lean image has no sharp.
