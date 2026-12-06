---
"fffleet-orchestrator": patch
---

Add `deploy/tunnel/`: the sshd-side kit for worker tunnels (an `fftunnel` `Match` drop-in, a fail-closed `AuthorizedKeysCommand` helper, a revocation reaper, a systemd unit, an end-to-end check script and a README). Nothing in the packages changes. Unverified until run on a real host.
