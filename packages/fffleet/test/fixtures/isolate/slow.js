// Isolated executor test fixture: answers after 600 ms, unless aborted first.
export default {
  type: 'iso-slow',
  isolate: true,
  async run(spec, rt) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 600);
      rt.signal.addEventListener('abort', () => { clearTimeout(timer); reject(rt.signal.reason); }, { once: true });
    });
    return { exitCode: 0, outputs: [] };
  },
};
