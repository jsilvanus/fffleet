---
"fffleet": minor
"fffleet-executors": minor
---

Isolated executors and the media executors are tighter. An isolated child now gets a reduced environment (no worker tokens or cloud keys), stops when its worker disconnects, and uses the job's own timeout when the job sets one. Inputs have a 256 MiB size limit, and an output's `maxBytes` is capped. A PDF page that would render too many pixels is refused with the largest dpi that fits. The security notes now cover the tunnel worker state directory and the child's environment.

New in isolated executors: a job with `stdin: true` can send its bytes through the job API. The child gets them as a file (`rt.stdinPath`), after stdin is closed, and the descriptor's `maxStdinBytes` caps them. The image executor reads a stdin job with no named input, and an image job may be analysis only (no `operations`). A resize can set a `background` colour for `contain` letterboxing.
