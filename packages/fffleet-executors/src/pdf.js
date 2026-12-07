// PDF executor (job type "pdf"): page count, or one page rendered to PNG, with poppler (pdfinfo, pdftoppm).
//
// Spec:
//   inputs:  [{ name: "document", uri }]                  file:, http(s):, or s3:
//   pdf:     { input?: "document", op: "pageCount" | "renderPage", page?: 1.., dpi?: 36..600 (default 150) }
//   outputs? [{ name: "page", uri, maxBytes? }]           renderPage only; default inline:
//
// Results: pageCount gives an inline "info" output with { pageCount } as JSON. renderPage gives a "page" output
// (image/png). The tools run with argument lists (no shell) and are killed after their time limit.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ExecutorError, checkOutputLimits, deliver, findInput, intIn, outputFor, stageInput } from './stage.js';

const exec = promisify(execFile);
const INFO_TIMEOUT_MS = 15_000;
const RENDER_TIMEOUT_MS = 60_000;
const MAX_PAGE = 10_000;

export const PDF_LIMITS = {
  maxPixels: 40_000_000,       // a rendered page above this many pixels is refused before pdftoppm runs
};

/** Runs a poppler tool and maps its failures to fffleet errors. */
async function tool(name, args, { rt, timeout, code }) {
  try {
    return await exec(name, args, { timeout, signal: rt.signal, maxBuffer: 1024 * 1024, encoding: 'utf8' });
  } catch (err) {
    if (rt.signal.aborted) throw rt.signal.reason;
    if (err.code === 'ENOENT') throw new ExecutorError('TOOL_MISSING', `${name} is not installed on this worker`, { status: 500 });
    if (err.killed) throw new ExecutorError('TIMEOUT', `${name} timed out after ${timeout} ms`, { status: 500 });
    const stderr = String(err.stderr ?? '').trim().slice(-2000) || null;
    throw new ExecutorError(code, `${name} failed: ${stderr ?? err.message}`, { status: 422, details: { stderrTail: stderr } });
  }
}

/**
 * Refuses a page that would render above PDF_LIMITS.maxPixels at `dpi`. The page size comes from pdfinfo, since
 * pdftoppm would allocate the whole bitmap. A page pdfinfo cannot report (past the end) is left to pdftoppm, which
 * fails with RENDER_FAILED as before.
 */
async function checkPageSize(path, page, dpi, rt) {
  let stdout;
  try {
    ({ stdout } = await tool('pdfinfo', ['-f', String(page), '-l', String(page), path], { rt, timeout: INFO_TIMEOUT_MS, code: 'RENDER_FAILED' }));
  } catch (err) {
    if (err instanceof ExecutorError && err.code === 'RENDER_FAILED') return;
    throw err;
  }
  const m = /^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/m.exec(stdout);
  if (!m) return;
  const width = Number(m[2]);
  const height = Number(m[3]);
  const pixels = (width * dpi / 72) * (height * dpi / 72);
  if (pixels <= PDF_LIMITS.maxPixels) return;
  const maxDpi = Math.floor(72 * Math.sqrt(PDF_LIMITS.maxPixels / (width * height)));
  throw new ExecutorError('PAGE_TOO_LARGE', `page ${page} is ${width} x ${height} pts; at ${dpi} dpi it would be ${Math.round(pixels)} pixels (the limit is ${PDF_LIMITS.maxPixels}). The largest dpi that fits this page is ${maxDpi}`, {
    status: 422,
    details: { page, widthPts: width, heightPts: height, dpi, maxDpi },
  });
}

function parsePdfSpec(spec) {
  const cfg = spec.pdf;
  if (!cfg || typeof cfg !== 'object') throw new ExecutorError('INVALID_SPEC', 'a pdf job needs a "pdf" object');
  if (cfg.op !== 'pageCount' && cfg.op !== 'renderPage') throw new ExecutorError('INVALID_SPEC', 'pdf.op must be pageCount or renderPage');
  return {
    op: cfg.op,
    input: typeof cfg.input === 'string' ? cfg.input : 'document',
    page: intIn(cfg.page, 1, MAX_PAGE, 1, 'page'),
    dpi: intIn(cfg.dpi, 36, 600, 150, 'dpi'),
  };
}

async function run(spec, rt) {
  const cfg = parsePdfSpec(spec);
  const input = findInput(spec, cfg.input, rt);
  checkOutputLimits(spec);
  const path = await stageInput(input, rt);

  if (cfg.op === 'pageCount') {
    const { stdout } = await tool('pdfinfo', [path], { rt, timeout: INFO_TIMEOUT_MS, code: 'PDF_INVALID' });
    const m = /^Pages:\s+(\d+)/m.exec(stdout);
    if (!m) throw new ExecutorError('PDF_INVALID', 'pdfinfo did not report a page count');
    const data = { pageCount: Number(m[1]) };
    const json = Buffer.from(JSON.stringify(data));
    return { exitCode: 0, outputs: [{ name: 'info', uri: 'inline:', bytes: json.length, contentType: 'application/json', data }], stderrTail: null };
  }

  await checkPageSize(path, cfg.page, cfg.dpi, rt);
  const dir = await mkdtemp(join(rt.workDir, 'render-'));
  try {
    const prefix = join(dir, 'page');
    await tool('pdftoppm', ['-png', '-singlefile', '-r', String(cfg.dpi), '-f', String(cfg.page), '-l', String(cfg.page), path, prefix], {
      rt,
      timeout: RENDER_TIMEOUT_MS,
      code: 'RENDER_FAILED',
    });
    const buf = await readFile(`${prefix}.png`).catch(() => {
      throw new ExecutorError('RENDER_FAILED', `page ${cfg.page} was not rendered (is the document ${cfg.page} pages long?)`);
    });
    const entry = await deliver(outputFor(spec, 'page'), buf, { contentType: 'image/png', rt });
    return { exitCode: 0, outputs: [{ ...entry, page: cfg.page, dpi: cfg.dpi }], stderrTail: null };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export default {
  type: 'pdf',
  isolate: true,
  memoryMb: 256,
  timeoutMs: 120_000,
  run,
};
