const { SUBSCRIPTIONS_SOURCE, CONNECT_SOURCE, REVIEW_SCRATCH } = process.env;
if (!SUBSCRIPTIONS_SOURCE || !CONNECT_SOURCE || !REVIEW_SCRATCH) {
  throw new Error('Use node scripts/recovery-balance/run.mjs with the two local checkouts.');
}

export default {
  root: import.meta.dirname,
  envDir: false,
  cacheDir: REVIEW_SCRATCH,
  resolve: { alias: { 'subscriptions-src': SUBSCRIPTIONS_SOURCE, 'connect-src': CONNECT_SOURCE } },
  test: {
    environment: 'node',
    include: [
      process.env.REVIEW_SUITE === 'consolidation'
        ? 'consolidation.contract.mjs'
        : process.env.REVIEW_SUITE === 'reports' ? 'reports.contract.mjs' : 'balance.contract.mjs',
    ],
    globals: true,
    passWithNoTests: false,
  },
};
