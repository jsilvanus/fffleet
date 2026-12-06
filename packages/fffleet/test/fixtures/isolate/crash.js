// Isolated executor test fixture: dies without answering.
export default {
  type: 'iso-crash',
  isolate: true,
  async run() {
    process.exit(3);
  },
};
