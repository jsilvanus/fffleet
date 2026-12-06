// Isolated executor test fixture: answers at once with the spec's payload as an output size.
export default {
  type: 'iso-ok',
  isolate: true,
  async run(spec, rt) {
    rt.setState('running');
    rt.progress({ pct: 50 });
    return { exitCode: 0, outputs: [], echo: spec.payload ?? null };
  },
};
