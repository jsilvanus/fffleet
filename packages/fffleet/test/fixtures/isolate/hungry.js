// Isolated executor test fixture: allocates heap until V8 gives up.
export default {
  type: 'iso-hungry',
  isolate: true,
  async run() {
    const keep = [];
    for (;;) keep.push(new Array(100000).fill({ x: keep.length }));
  },
};
