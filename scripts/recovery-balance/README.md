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

The two arguments are local paths. The check exercises the source in those directories, so it can also test newer revisions. The default runner uses Subscriptions’ installed Vitest, skips dotenv and clears its temporary cache on exit. No network, store configuration, database, credentials, WASM build or CI secrets are required. This is an explicit cross-repository check outside the ordinary Flows test command.

Expect 15 tests. They compare the direct and prefixed discovery digests with the Flows registry and pass synthetic requests through the Connect provider into the Subscriptions app’s `/mcp/flows` handler. A balance of 3383 minor units stays an integer with exponent 0 for JPY, 2 for USD and 3 for KWD. The old cents read remains available only for two-decimal currencies. The examples check the three default tools, every combination of server policy, grant and viewer opt-in, expiry at the boundary, narrower permissions after discovery, the wrong contract, a stale attempt and a failed audit.

An invalid invocation or missing checkout exits 2. A failed assertion exits nonzero. For a negative control, substitute the previous Connect policy from [#193](https://github.com/Archway-AI/mcp-server/pull/193) in a separate checkout. The new read should fail the policy assertion.

By default identity, grants, time, tenant records, audit storage, DNS and HTTP transport are local fixtures. Unexpected engine, global fetch and write calls fail the check. The result covers the read contract only. Hosted authentication, database isolation, approval execution and payment settlement require separate evidence.

## Optional PostgreSQL 18 replay

Run with an unprivileged OS account and PostgreSQL 18 `initdb` and `pg_ctl` in PATH. The installation must include pgcrypto and pg_trgm. Use Subscriptions [#240 at 0185dc44a](https://github.com/Archway-AI/archway-subscriptions/commit/0185dc44add1e4f4a114224d88466032ab19d757) and Connect [#194](https://github.com/Archway-AI/mcp-server/pull/194) at the revision above to reproduce the database checks.

```sh
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server --postgres
```

The runner starts a fresh cluster on a random loopback port. It accepts no database URL. Before applying the Subscriptions SQL files in lexical order it checks the database version and data directory. The test creates synthetic tenants, customers, contracts and payment history. Reads use the application role in a read-only repeatable-read transaction. Audit writes use the PostgreSQL audit repository. The runner stops the cluster and removes its temporary directory on exit.

Expect 16 cases. The additional case attempts to read a second tenant’s existing contract with the first tenant’s grant. It checks a denied response, a successful read by the owner and separate persisted audit counts under row-level security. Both tenants use the same attempt reference. Run without the flag for the original 15 in-memory cases. The identity, approval and network boundaries remain simulated in both modes.

## Verify the reporting profile separately

Use this branch with [Subscriptions #379](https://github.com/Archway-AI/archway-subscriptions/pull/379) at `dda665436470e12b4fc2ca58f66e4983f22414a5` and [MCP Server #196](https://github.com/Archway-AI/mcp-server/pull/196) at `5938eb431d1863b29c598e5a5b7af601700b0351`. The balance commands above also run against this combination.

```sh
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server --reports
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server --reports-postgres
```

The first command runs eight reporting tests against the real Flows registry, Connect provider and in-process Subscriptions API. The second applies the Subscriptions migrations in a disposable PostgreSQL 18 cluster and runs fourteen tests including two-tenant audit isolation and the reservation review below. It requires the same local binaries and non-root user as the recovery suite. No remote database URL is accepted.

The two default readers use a separate `archway-subscriptions-reports` connection. The retained revenue fixture starts at 2,500 KWD minor units and ends at 3,000, so net retention is 12,000 basis points. Guest gift email events remain separate from notifications and queue totals. Server, grant and upstream viewer restrictions must each be sufficient to hide the tool. Failures must withhold results. Replaying with the prior #194 Connect preset should fail because reporting discovery is missing.

These fixtures exercise local routing, exact descriptors, account isolation, evidence and expiry. Hosted authorization, merchant inputs, inbox outcomes and runtime approvals require separate checks.

### Optional reservation review

The new query is `subscriptions_recovery_claims` for direct calls and `archway-subscriptions-reports__subscriptions_recovery_claims` through Connect. The default two reads are unchanged. A reviewed server policy, workflow grant, dedicated tenant viewer binding and enabled PostgreSQL reader are all required. Use the unqualified name in server policy and viewer grants. Never pass a tenant ID to the query.

With `{"threshold_minutes":60}`, the PostgreSQL test inserts a pending Shopify reservation, a refused portal reservation and an explicitly simulated portal outcome. Check that the three reservations include exactly one aged item and one simulation. Confirm that the second tenant sees no evidence and a review hold. A missing binding, revoked grant or failed audit must withhold results. The test checks the direct and qualified discovery hashes before consuming the report. An older Connect policy (#195) refuses the explicit read. The earlier Subscriptions descriptor (#377) lacks the simulation field and fails the hash check.

These are reservation counts. Keep request reconciliation separate. Stop for missing evidence, simulations or any review flag. The query cannot confirm recipient delivery or authorize a retry.

## Check a subscription consolidation

Use Flows' Subscriptions manifest 1.6.0 with the Subscriptions aggregate status reader and the Connect policy for explicit status reads. From the Flows checkout, run the following command against the two local source trees.

```sh
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server --consolidation
```

Expect 42 checks. The runner uses the Flows registry, Connect federation provider, authenticated Subscriptions `/mcp` endpoint and grant checks in one process. The test supplies a local clock, identities, authority, audit acknowledgements, journal rows and transport. It performs no provider or database calls. The older Connect reporting policy should fail the status admission check. Database isolation, hosted permissions and merchant approvals require separate evidence.

To include the PostgreSQL journal, use the PostgreSQL 18 prerequisites above with [Subscriptions #428](https://github.com/Archway-AI/archway-subscriptions/pull/428) and [Connect #199](https://github.com/Archway-AI/mcp-server/pull/199).

```sh
node scripts/recovery-balance/run.mjs ../archway-subscriptions ../mcp-server --consolidation-postgres
```

Expect the same 42 checks plus four database cases. These cases commit synthetic two-contract holds and read them through the Subscriptions PostgreSQL provider as `sub_app`. They check that reading leaves both holds intact, withdrawal releases them, unresolved dispatch requires review and a recorded no-change resolution becomes visible. Two stores can share an operation ID without sharing the result. A mismatched execution pin or an uninstalled store blocks access. The grant service, audit acknowledgements and network remain local fixtures. This replay never dispatches a Shopify change.

Studio lists **Check consolidation status** and **Check consolidation status in Connect** as lookups. The manifest grants no access. Keep the five preset reads unchanged. The optional read requires all of these conditions.

- The aggregate server `archway-subscriptions` at `/mcp` and the workflow grant both explicitly allow `subscriptions_consolidation_status`. The Flows and Reports profiles cannot expose this lookup.
- Subscriptions has a status provider and a synchronous binding that accepts the authenticated owner or administrator. Shadow mode disables this lookup.
- The authority verifies the exact operation, store, organization, workspace, actor and role. It must acknowledge the audit for this access and confirm the same unexpired grant before and after the journal read.

Through Connect, select `archway-subscriptions__subscriptions_consolidation_status`. Pass only the server-issued operation ID, for example `{"operationId":"01950000-0000-7000-8000-000000000034"}`. Never provide tenant, approval or payment details.

The result may be `reserved`, `review_required`, `withdrawn`, `unchanged` or `contracts_combined`. For an unresolved or unavailable result, stop and ask the owner to review it. Every result keeps `retryAllowed` false and `renewals` at `not_assessed`. No outcome confirms payment or delivery, authorizes a retry or changes a subscription.

### Gift checkout decisions

Run `--reports-postgres` against Subscriptions with the optional gift reader and Connect with the named reports policy. The fixture uses the real gift decision writer to record a request in November and a handoff four seconds into December. The November report must count one handoff and leave payment unverified. The second tenant must see an empty report requiring review.

The fixture compares both discovery descriptors with the extension registry. Removing the reader, server policy, principal grant or tenant viewer grant must suppress discovery and prevent dispatch. Invalid input, an audit failure and a revoked grant must withhold results. This test does not open checkout, collect money or connect to a hosted tenant.

The reports contract also exercises contradictory responses after the application reader and audit have completed. It checks that Connect withholds mismatched inputs, incorrect rates, false delivery or payment conclusions and inconsistent text. Run both reports modes with a checkout containing the Subscriptions report validation change. A successful HTTP exchange alone cannot qualify a report. The PostgreSQL cases use local fixtures only.

### Payment recovery by horizon

Pair the 1.8.0 registry with [Subscriptions #498](https://github.com/Archway-AI/archway-subscriptions/pull/498) and [Connect #202](https://github.com/Archway-AI/mcp-server/pull/202). Run both reporting commands above. The optional direct tool is `subscriptions_recovery_cohort` and the federated name is `archway-subscriptions-reports__subscriptions_recovery_cohort`. Use a reviewed reporting connection and grant the upstream name in each of the server, principal and report viewer policies. No implicit grant is sufficient.

Pass one currency and a 7-, 14- or 30-day horizon. For example, `{"currency":"KWD","horizon_days":7}` reports the first failed charges from the last 90 days. Charges still within the horizon remain pending and do not affect the rate. An absent rate means there were no mature observations. A zero rate requires at least one mature charge. Keep overlapping horizons separate. Amounts are gross receipts before costs and refunds.

The PostgreSQL fixture includes a success exactly seven days after the first failure, one pending observation and an unrelated tenant. The 30-day window has no mature charges. Other controls cover discovery, grant changes, invalid results and a failed audit. The lookup never initiates a retry.

### Paid retention after a save offer

Use the 1.9.0 registry with [Connect #203](https://github.com/Archway-AI/mcp-server/pull/203) and [Subscriptions #520](https://github.com/Archway-AI/archway-subscriptions/pull/520) for the pilot or [#521](https://github.com/Archway-AI/archway-subscriptions/pull/521) for the later schema. Run both reporting commands above. The optional lookup is `subscriptions_paid_save_cohort` or `archway-subscriptions-reports__subscriptions_paid_save_cohort` through Connect. The upstream viewer, server policy and principal grant must each allow the exact upstream name.

Pass one offer, currency and horizon, for example `{"offer_kind":"delay_days","currency":"KWD","horizon_days":30}`. The first customer acceptance per subscription in 180 days determines the offer. Look for `paid_and_retained` divided by `eligible` at 30, 60 or 90 days. Pending and undated cases are reported separately. A missing rate means the denominator is empty. Gross first payments include customers who paid and then cancelled within the window. Avoid adding overlapping windows and drawing conclusions about causal lift.

The PostgreSQL example has one customer who pays on day 30 and cancels on day 60. The day 90 observation is pending. The second accepted offer gets no credit. The example also checks an unrelated store, a different currency and a failed audit. No payment or retry is initiated.
