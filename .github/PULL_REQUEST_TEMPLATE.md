## Summary

Describe what changed and why. Link any related issue.

## Checklist

- [ ] Changes stay Apache-2.0 compatible (no AGPL, GPL, SSPL, or enterprise-only directories)
- [ ] No raw credentials or secrets appear in code, tests, fixtures, or flow definitions
- [ ] If SQL tables or migrations changed, `sql/migrations.json`, `FORCE ROW LEVEL SECURITY` policies, and `sql/setup-app-role.sql` are updated
- [ ] If Temporal workflow execution changed in a replay-visible way, changes are gated behind a new patch ID
- [ ] If files under `agent-pack/` changed, `agent-pack/archway.manifest.json` digests and byte lengths are updated
- [ ] Relevant tests, `node scripts/check-invariants.mjs`, and `node scripts/check-source-grep-tests.mjs` pass

## Verification

List the exact commands run and their results.
