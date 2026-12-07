---
"fffleet-orchestrator": minor
"fffleet": patch
"fffleet-worker": patch
---

`fffleet-orchestrator backup <dir>` and `restore <dir>` save and restore the state file (jobs and tunnel enrolments) and the clients file. The signing key is included only with `--with-signing-key`. Restore checks checksums and integrity first and needs `--force` to replace files. See docs/operations.md.
