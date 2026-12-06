---
"fffleet": minor
"fffleet-worker": minor
"fffleet-orchestrator": minor
"fffleet-executors": minor
---

New package `fffleet-executors` (P11): isolated `image` executor (sharp: resize and convert to WebP, PNG, JPEG or AVIF, one output per operation, metadata and dominant colour analysis) and `pdf` executor (poppler: page count and page render to PNG). Load with `FFFLEET_EXECUTORS=fffleet-executors`.
