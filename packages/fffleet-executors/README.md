# fffleet-executors

Image and PDF executors for fffleet workers. Both run isolated (one child process per job, see `docs/security.md`), so a crash or out-of-memory error fails only that job.

- **image** (`type: "image"`): sharp. Resize and convert one input into one output per operation (WebP, PNG, JPEG, AVIF). Optional analysis: metadata and dominant colour.
- **pdf** (`type: "pdf"`): poppler (`pdfinfo`, `pdftoppm`). Page count, or one page rendered to PNG.

sharp and poppler are native dependencies. Use this package in the media worker image (`fffleet-worker-media`); the lean worker image does not need them.

## Use

```sh
FFFLEET_EXECUTORS=fffleet-executors npx fffleet-worker
```

Or only one of them: `FFFLEET_EXECUTORS=fffleet-executors/image`.

## Image job

```js
await fleet.submit({
  kind: 'batch',
  type: 'image',
  inputs: [{ name: 'source', uri: 's3://bucket/uploads/a.jpg' }],   // file:, http(s):, s3:
  image: {
    operations: [
      { name: 'thumb', resize: { width: 320, height: 320, fit: 'cover' }, format: 'webp', quality: 80 },
      { name: 'preview', resize: { width: 1080, fit: 'inside', withoutEnlargement: true }, format: 'jpeg', quality: 85 },
    ],
    analysis: ['metadata', 'dominantColor'],
  },
  outputs: [{ name: 'thumb', uri: 's3://bucket/thumbs/a.webp' }],       // optional; default inline:
});
```

- `resize.fit`: `cover` (default), `contain`, `fill`, `inside`, `outside`. `withoutEnlargement` keeps smaller sources at their size.
- `resize.background`: `{ r, g, b, alpha? }` (r, g, b integers 0-255, alpha 0-1, default 1) fills the letterbox of a `contain` resize, for example a transparent square logo on a white square.
- `operations` may be left out or empty when `analysis` is asked for: the job then returns only the `analysis` output.
- `density` (72–1200, default 300) applies to vector input such as SVG.
- Each operation gives an output with `width`, `height`, `format` and `size`. Inline outputs carry `base64`.
- `analysis` adds an inline `analysis` output with JSON: `metadata` (width, height, format, hasAlpha, pages) and `dominantColor` (`{ r, g, b, hex }`).

**Image over stdin.** A job with `stdin: true` and no input named `source` reads its image from stdin: send the bytes through the job API (`POST /v1/jobs/:id/stdin`, or `job.write()` and `job.endStdin()` in the client) and the job starts once stdin is closed. This works on isolated runs only (the image and pdf executors are always isolated). The stdin is capped at `maxStdinBytes` on the executor descriptor (default 256 MiB); over the cap the job fails with `INPUT_TOO_LARGE` (413). The executor reads it as an input, so `maxInputBytes` applies too.

Limits: 40 megapixels of input (`limitInputPixels`), 16 operations per job, 10 000 pixels per side, 8 MiB per output unless the output sets `maxBytes` (at most 64 MiB for `inline:` outputs and 1 GiB for others). Inputs are capped at 256 MiB (`LIMITS.maxInputBytes`); an input may set a lower `maxBytes`, never a higher one. Refused inputs fail with `INPUT_TOO_LARGE` (413). The values are in `LIMITS` in `src/image.js` and `src/stage.js`.

## PDF job

```js
await fleet.submit({ kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: 'https://.../a.pdf' }], pdf: { op: 'pageCount' } });
// result: outputs[0].data.pageCount

await fleet.submit({ kind: 'batch', type: 'pdf', inputs: [{ name: 'document', uri: 's3://.../a.pdf' }], pdf: { op: 'renderPage', page: 1, dpi: 150 } });
// result: outputs[0] is "page", image/png
```

`dpi` is 36–600 (default 150); `page` starts at 1. `pdfinfo` has a 15 s limit and `pdftoppm` 60 s. A missing tool fails with `TOOL_MISSING`. A page that would render above 40 megapixels at the requested dpi fails with `PAGE_TOO_LARGE` (422), and the error names the largest dpi that fits that page.

## Application-specific parts stay in the application

Variant names and sizes, database rows, tenant paths and access rules belong to the app. The app submits one job per asset with its own operations and reads the result.

## Tests

`npm test` runs the unit tests. They generate their fixtures (a PNG with sharp, a small PDF written in the test), so no binary files are committed. The PDF tests are skipped when `pdfinfo` is not installed.
