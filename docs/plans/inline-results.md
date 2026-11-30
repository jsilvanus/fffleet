# Plan: inline results for batch jobs, and a flash-analysis executor

Status: **implemented on this branch, pending review.** Decisions from Juha (2026-11-30): 8 MiB ceiling, built-in flash executor, consumer owns the verdict, snapshots persist without the inline payload, content-derived ids kept. Contract v1 stays; every change is additive. Behaviour is documented in the README ("Inline results" and "Flash analysis").

## Problem

A batch job's results leave the job in one of two ways:

- as **files** written to an endpoint (`file:`, `http(s):` PUT, `s3://`), so the client must fetch them afterwards;
- as **inline data** only for `type: 'ffprobe'`, which returns ffprobe's JSON in `outputs[].data` (`uri: 'inline:'`).

Stream jobs have `stdout: true`, which gives raw bytes but needs a reader attached while the job runs. Nothing lets a *batch* job that runs an ffmpeg-based analysis hand a small result (a JSON report, a few kilobytes) back in the job snapshot. A client that wants one has to provision an S3 key or an HTTP URL just to read a few numbers.

The first wanted user is a signage app's flash check (a video is analysed for flashing light, and the report is shown to the operator). That app needs: submit a video, get a small JSON report back in the job result, no storage round trip.

## What exists today (verified in the code)

- `packages/fffleet/src/ffprobe.js` returns `{ name: 'probe', uri: 'inline:', bytes, data }`; `data` is the parsed JSON, capped by `MAX_RESULT_BYTES` (1 MiB) on stdout.
- `packages/fffleet/src/types.js` already declares `OutputResult.data` ("small result returned inline").
- `packages/fffleet/src/contract.js` does **not** accept `inline:` as an output scheme in a spec. `ALL_SCHEMES` covers file, http(s), passthrough and s3 only.
- `packages/fffleet/src/executor.js` builds outputs per scheme (`upload: false | 'http' | 's3'`). An unknown output scheme is not an inline path.

So the result type exists; the spec side and the batch executor path do not.

## Goals

1. A batch job can declare an output whose result comes back **inline** in the job snapshot.
2. Size is bounded and enforced. A result over the cap **fails the job**; it is never truncated.
3. A generic, reusable executor (`flash-analysis`) produces a compact report from a video input, without any storage round trip for the result.
4. Existing clients and workers keep working unchanged.

## Non-goals

- Inline **binary** video or image output. Use files or `stdout` for that.
- Streaming results of unbounded size. Inline is for results that fit the cap.
- Any product-specific logic in the fffleet packages (per `CLAUDE.md`, "keep it generic"). The flash criteria are a public standard, and the accessibility verdict stays with the consumer.

## Proposal

### 1. Spec: inline output (batch jobs only)

```js
outputs: [{ name: 'report', uri: 'inline:', contentType: 'application/json', maxBytes: 1048576 }]
```

Rules, checked in `validateSpec`:

- `uri` must be exactly `inline:`. It is valid only on `kind: 'batch'`. On a stream job it is a 422, as stream outputs already are for `stdout`.
- `maxBytes` is optional. Default 1 MiB (1048576). It must be a positive integer not above the worker's ceiling (see §2). A larger value is a 422, not a silent clamp.
- `contentType` is optional. `application/json` means the executor parses the bytes and returns `data`. Any other type returns `base64` instead.
- No `name` collision with other outputs (already true today).
- An inline output needs no `{{output:name}}` placeholder to be useful, but if ffmpeg must write to it, `{{output:name}}` maps to a scratch file that is read back and deleted after the job, the same way a local output is written and then discarded.
- Inline outputs are allowed in `variants[].outputs` with the same rules.

Placement: when a spec has an inline output, `validateSpec` adds `result:inline` to `requires`. Workers report that capability only when they support this contract revision, so an old worker never receives such a job. This follows the existing `requires` mechanism; no new routing logic.

### 2. Limits

| Limit | Default | Ceiling | Where enforced |
|---|---|---|---|
| Per output `maxBytes` | 1 MiB | 8 MiB (a constant in `contract.js`, no env setting) | spec validation (422) and again after the run |
| Total inline bytes held per job | the sum of its inline outputs' `maxBytes` | same ceiling | spec validation |
| Snapshot list endpoint | no `data` | | `GET /v1/jobs` leaves inline data out; `GET /v1/jobs/:id` includes it |

Why 8 MiB as the hard ceiling: the orchestrator keeps job snapshots in memory and forwards them over SSE; a large payload repeated on every event would be a real cost.

Overflow is a **failure**: the job ends `failed` with error code `OUTPUT_TOO_LARGE` and the measured size, and no partial data is returned. A consumer that gets this error can retry with a larger `maxBytes` (within the ceiling) or with a smaller output.

### 3. Results and events

- Result shape in the snapshot: `{ name, uri: 'inline:', bytes, data }` for JSON, `{ name, uri: 'inline:', bytes, base64 }` otherwise. `bytes` is the size measured on disk.
- The data is carried **only in the final event and the snapshot**. Progress events never carry it. The SSE stream stays small while the job runs.
- Job snapshots are persisted across orchestrator restarts (decided by Juha, 2026-11-30), but the inline payload is **not** persisted. Only the final summary (state, error, outputs' `name`, `uri`, `bytes`, and the report's summary fields) is stored. A restart therefore never leaves a result without its summary, and the stored payload stays out of disk and backups. The content-derived `id` is kept, so a retry still returns the existing job.

### 4. Flash-analysis executor (`type: 'flash-analysis'`)

Spec:

```js
{
  kind: 'batch',
  type: 'flash-analysis',
  inputs: [{ name: 'video', uri: 'https://…' }],   // or file:, s3:; staged as for any batch job
  outputs: [{ name: 'report', uri: 'inline:', contentType: 'application/json', maxBytes: 262144 }],
  'flash-analysis': {
    standard: 'wcag-2.3.1',  // the only value at first
    sampleFps: 25,           // frames per second sampled from the video
    width: 64,               // frames are scaled to this width (height keeps the aspect ratio, even)
    maxSeconds: null,        // optional cut-off for very long inputs
  },
  timeoutMs: 900000,
}
```

Method:

1. The executor runs ffmpeg (`-vf scale=<width>:-2,fps=<sampleFps>`, `-f rawvideo -pix_fmt rgb24 pipe:1`) and **reads the frames itself** from the pipe. Raw frames are never an output, so no large intermediate leaves the worker.
2. Per frame, it computes the mean relative luminance (WCAG formula on linearised sRGB) and a red-flash measure (the same formula on the saturated-red component). Sampling and downscaling are approximations; this is stated in the report's `limitations`.
3. It finds **flashes**: opposing changes of at least 10 % of the maximum relative luminance between consecutive samples, where the darker state is below 0.80, as WCAG 2.3.1 defines a general flash. The red-flash metric follows the same pattern for saturated red.
4. It reports **facts**, not a verdict:

```json
{
  "standard": "wcag-2.3.1",
  "durationSeconds": 3612.4,
  "sampleFps": 25,
  "width": 64,
  "generalFlashes": {
    "count": 14,
    "maxInAnyOneSecond": 2,
    "exceedsThreePerSecond": false,
    "intervals": [{ "startSeconds": 812.3, "endSeconds": 812.8 }]
  },
  "redFlashes": { "count": 0, "maxInAnyOneSecond": 0, "exceedsThreePerSecond": false, "intervals": [] },
  "limitations": [
    "sampled at 25 fps; flashes shorter than the sample spacing can be missed",
    "frames scaled to 64 px before measuring; small high-contrast areas can average out",
    "not validated against a reference clip set"
  ]
}
```

The report carries no frames and no per-frame series, so its size grows with the number of flashes, not the length of the video. A two-hour input with a few hundred flashes stays far below the default cap.

Whether a video passes, and what the operator sees, is the consumer's decision. The executor says whether more than three flashes occurred in any one second; it does not refuse or warn.

Where it lives: a built-in executor in `packages/fffleet-worker`, next to the ffprobe executor, claimed as `type:flash-analysis` only when ffmpeg is present (same pattern as `type:ffprobe`). Alternative in Open questions.

### 5. How a consumer calls it

Generic pattern, using the existing client:

```js
const job = await fleet.submit({
  id: `flash-${contentHash}`,            // same video, same id: a retry returns the existing job (200)
  kind: 'batch',
  type: 'flash-analysis',
  inputs: [{ name: 'video', uri: presignedGetUrl }],
  outputs: [{ name: 'report', uri: 'inline:', contentType: 'application/json' }],
  'flash-analysis': { standard: 'wcag-2.3.1', sampleFps: 25, width: 64 },
  timeoutMs: 900000,
});
// read the final event (the client's final-state wait), then:
const report = final.outputs.find(o => o.name === 'report').data;
```

Notes for consumers:

- Use a content-derived `id` so a repeated request does not run the analysis twice.
- Handle `OUTPUT_TOO_LARGE` and `failed` states; do not assume a report exists.
- The consumer decides what to show. The Sissi-side wiring (its flash check, currently warn-only per simple-smart-signage PR #27) is implemented in that repository, not here.

## Failure modes

| Situation | Result |
|---|---|
| Output over `maxBytes` | `failed`, `OUTPUT_TOO_LARGE`, no data |
| Inline output on a stream job | 422 at submit |
| Worker without `result:inline` | not placed (requires); queued until one exists |
| No ffmpeg on worker | `type:flash-analysis` not claimed; queued |
| Input unreadable | `failed`, `INPUT_FAILED` (existing) |
| Worker lost mid-run | `failed`, `WORKER_LOST` (existing); resubmit with the same id after it finishes |
| Timeout | `failed`, `TIMEOUT` (existing) |

## Security

- The inline output is written only to the worker's scratch directory. It cannot be pointed at an arbitrary path.
- The report contains numbers and timestamps only. No frames leave the worker.
- Inputs are subject to the existing scheme rules and the address guards of the client.

## Compatibility

- Contract stays `1`. `inline:` as an output is new, so an older worker rejects it. The `result:inline` requirement routes such jobs only to new workers.
- `GET /v1/jobs` changes: inline data is omitted from list responses. This is the one behaviour change for existing clients, and only for jobs that use inline outputs (`ffprobe` jobs too, if they were already returning `data` there; to be confirmed in tests before the change ships).
- `types.js`, `index.d.ts` and `server.d.ts` get the new spec and result fields. README "The job contract" gets the paragraph. Both change together, as `CLAUDE.md` requires.

## Test plan (for the implementation PR)

- Unit: `validateSpec` accepts and rejects inline outputs (stream, bad `maxBytes`, over-ceiling, variants); `requires` gains `result:inline`.
- Unit: executor inline path returns `data` for JSON and `base64` otherwise; overflow fails with `OUTPUT_TOO_LARGE`; scratch file removed.
- Unit: flash-analysis on synthetic frames. A fixed pattern of known flashes (generated by the test, no real footage) yields the expected count, intervals and `exceedsThreePerSecond`. Red-flash case included.
- E2E (real ffmpeg, in-process worker): a generated 10 s clip with a known flash pattern returns the expected report through `POST /v1/jobs` and the final snapshot.
- Integration: list endpoint omits data; SSE progress events omit data.

Nothing here has been run against a real fleet or real broadcast footage. The flash rule must be checked against the WCAG 2.3.1 text and a reference clip set before anyone relies on the verdict.

## Implementation steps (after approval)

1. `contract.js`: inline output validation, `result:inline` requirement, `FFFLEET_INLINE_MAX_BYTES` ceiling.
2. `executor.js`: inline output path; overflow error.
3. `job-record.js` and the HTTP layer: data on final snapshot only; list endpoint without data.
4. Worker: capability `result:inline`; built-in `flash-analysis` executor and `type:flash-analysis`.
5. Types, README contract section, `docs/integration-guide.md` example.
6. Changeset (user-visible change in the three-package group).

## Open questions (for Juha)

1. **Flash executor location.** Recommended: built into `fffleet-worker`, claimed when ffmpeg exists (small, reusable, public standard). Alternative: an external module loaded through `FFFLEET_EXECUTORS`, keeping the worker image unchanged.
2. **Ceiling.** Recommended: default 1 MiB, ceiling 8 MiB. Higher only if a real report needs it.
3. **Persistence (decided).** Snapshots persist across restarts; the inline payload does not. Only the final summary is stored (see §3). Still to check before implementation: whether the orchestrator persists snapshots today and what its retention rule is.
4. **Verdict owner.** Recommended: the executor reports facts (counts, intervals, the three-per-second flag) and the consumer decides. Alternative: a `passes` boolean in the report.
5. **Sample rate.** 25 fps recommended for accuracy; the report size does not depend on it.
