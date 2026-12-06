---
"fffleet-worker": minor
---

Worker tunnels, part 3: a worker behind NAT can enrol itself with `FFFLEET_TUNNEL=auto`, `FFFLEET_ENROLL_TOKEN` and `FFFLEET_STATE_DIR`. It generates an ed25519 key with `ssh-keygen`, keeps its secret and key in the state directory, holds an `ssh -R` reverse tunnel open (restarted with backoff) and rotates its key at half the key's lifetime. The worker accepts its own secret as its token and registers with it. The tunnel command is run as an argument list, and every value from the orchestrator is validated before use.
