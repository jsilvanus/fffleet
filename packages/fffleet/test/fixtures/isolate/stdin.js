// Isolated executor test fixture: reports what arrived on the job's stdin (rt.stdinPath) as an inline output.
import { readFile } from 'node:fs/promises';

export default {
  type: 'iso-stdin',
  isolate: true,
  async run(spec, rt) {
    if (!rt.stdinPath) throw new Error('no stdinPath');
    const data = await readFile(rt.stdinPath);
    return { exitCode: 0, outputs: [{ name: 'seen', uri: 'inline:', bytes: data.length, text: data.toString('utf8') }] };
  },
};
