---
"fffleet": minor
"fffleet-worker": minor
---

Isolated executors (P10): an executor marked `isolate: true` runs each job in a child process. A crash or out-of-memory error fails only that job (`EXECUTOR_CRASHED`, `EXECUTOR_OUT_OF_MEMORY`), and cancel or timeout kill the child. `FFFLEET_EXECUTORS` modules can set `isolate: true`, `memoryMb` and `timeoutMs`.
