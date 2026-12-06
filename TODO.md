# TODO

Future work, not scheduled. Each item is a design to pick up later; the plan notes are in `plans/fffleet/plan.md` (project files) where they exist.

## P13b: packaged standby orchestrator for a LAN host

A minimal orchestrator for a host on the local network (for example a Raspberry Pi), used as the fallback in a worker's `FFFLEET_ORCHESTRATOR_URL` list when the main orchestrator is unreachable.

- Its own state file, signing key and clients file, with only the LAN apps in the clients file.
- No autoscaler and no cloud providers.
- Placement limited to `site:lan` capabilities. Jobs that need S3 or capabilities only the main site has are not eligible here and fail fast with a clear error code.
- A compose file and README under `deploy/standby/`. No tunnel needed.

Depends on P13a (failover lists) and P13c (state backup and restore).

## P14: peer federation between orchestrators

Each worker has exactly one home orchestrator. A job that cannot be placed locally is forwarded once to a peer orchestrator, and never again.

- Orchestrators authenticate to each other with Tunnus service tokens.
- Job ids carry a prefix naming the home orchestrator, so events and cancel go through the home.
- A loop guard: a forwarded job is never forwarded a second time.
- Events and cancel reach the caller via the home orchestrator.

Not started. Needs a design pass before any code.
