# fffleet-executors

## 2.14.0

## 2.13.0

## 2.12.0

### Minor Changes

- adddbcd: Isolated executors and the media executors are tighter. An isolated child now gets a reduced environment (no worker tokens or cloud keys), stops when its worker disconnects, and uses the job's own timeout when the job sets one. Inputs have a 256 MiB size limit, and an output's `maxBytes` is capped. A PDF page that would render too many pixels is refused with the largest dpi that fits. The security notes now cover the tunnel worker state directory and the child's environment.

  New in isolated executors: a job with `stdin: true` can send its bytes through the job API. The child gets them as a file (`rt.stdinPath`), after stdin is closed, and the descriptor's `maxStdinBytes` caps them. The image executor reads a stdin job with no named input, and an image job may be analysis only (no `operations`). A resize can set a `background` colour for `contain` letterboxing.

## 2.11.0

### Minor Changes

- 60ea465: New package `fffleet-executors` (P11): isolated `image` executor (sharp: resize and convert to WebP, PNG, JPEG or AVIF, one output per operation, metadata and dominant colour analysis) and `pdf` executor (poppler: page count and page render to PNG). Load with `FFFLEET_EXECUTORS=fffleet-executors`.
- 2f9ac1e: Media worker image (P12): `docker/worker.Dockerfile` has two build targets. `lean` (the default, `fffleet-worker`) is unchanged. `media` (`fffleet-worker-media`) adds `fffleet-executors` with sharp and poppler-utils, and sets `FFFLEET_EXECUTORS=fffleet-executors`. Both are published on release. CI smoke-tests the media image with a real image job, and checks that the lean image has no sharp.
