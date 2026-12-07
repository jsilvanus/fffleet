// Isolated executor test fixture: answers with the names of the environment variables it was started with.
export default {
  type: 'iso-env',
  isolate: true,
  async run() {
    return { exitCode: 0, outputs: [], keys: Object.keys(process.env) };
  },
};
