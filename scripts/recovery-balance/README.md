# Verify the recovery balance read offline

Run from the Flows checkout containing this directory. Use Node 24.11 or newer, three local checkouts with their normal development dependencies already installed, and the compiled Flows config package. To refresh that package offline with local dependencies, run `pnpm --filter @archwayai/flows-config build`.

| Repository     | Reference revision                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Flows registry | [#62](https://github.com/Archway-AI/archway-flows/pull/62) at `7cf9357381de578136849761abb54dd483f8d72a` plus this directory |
| Subscriptions  | [#276](https://github.com/Archway-AI/archway-subscriptions/pull/276) at `69d3e1b07246e3b56863600c0565bb5610401000`           |
| Connect        | [#194](https://github.com/Archway-AI/mcp-server/pull/194) at `efac2425381b30c97004615e898f5fb2cb6bc6f4`                      |

```sh
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server
```

The two arguments are local paths. The check exercises the source in those directories, so it can also test newer revisions. The runner uses Subscriptions’ installed Vitest, skips dotenv and clears its temporary cache on exit. No network, store configuration, database, credentials, WASM build or CI secrets are required. This is an explicit cross-repository check outside the ordinary Flows test command.

Expect 15 tests. They compare the direct and prefixed discovery digests with the Flows registry and pass synthetic requests through the Connect provider into the Subscriptions app’s `/mcp/flows` handler. A balance of 3383 minor units stays an integer with exponent 0 for JPY, 2 for USD and 3 for KWD. The old cents read remains available only for two-decimal currencies. The examples check the three default tools, every combination of server policy, grant and viewer opt-in, expiry at the boundary, narrower permissions after discovery, the wrong contract, a stale attempt and a failed audit.

An invalid invocation or missing checkout exits 2. A failed assertion exits nonzero. For a negative control, substitute the previous Connect policy from [#193](https://github.com/Archway-AI/mcp-server/pull/193) in a separate checkout. The new read should fail the policy assertion.

Identity, grants, time, tenant records, audit storage, DNS and HTTP transport are local fixtures. Unexpected engine, global fetch and write calls fail the check. The result covers the read contract only. Hosted authentication, database isolation, approval execution and payment settlement require separate evidence.
