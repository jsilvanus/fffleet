// Isolated executor test fixture: never answers until aborted.
export default {
  type: 'iso-hang',
  isolate: true,
  async run(spec, rt) {
    rt.setState('running');
    await new Promise((resolve, reject) => rt.signal.addEventListener('abort', () => reject(rt.signal.reason), { once: true }));
  },
};
