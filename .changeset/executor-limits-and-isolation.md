---
"fffleet": patch
"fffleet-executors": patch
---

Isolated executors and the media executors are tighter. An isolated child now gets a reduced environment (no worker tokens or cloud keys), stops when its worker disconnects, and uses the job's own timeout when the job sets one. Inputs have a 256 MiB size limit, and an output's `maxBytes` is capped. A PDF page that would render too many pixels is refused with the largest dpi that fits. The security notes now cover the tunnel worker state directory and the child's environment.
