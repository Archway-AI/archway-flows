# Public forms and chat

This reference covers per-link limits, idempotency checks, and caller-address configuration for public form and chat ingress (`/v1/ingress/forms/{token}` and `/v1/ingress/chat/{token}`). For reverse-proxy routing and Studio hosting, see [deploy/single-host/README.md](../deploy/single-host/README.md#hosting-forms-and-chat-publicly).

## Per-link limits

Public form and chat links apply these limits per link before the organization quota is charged.

| Limit | Default | Organization setting |
| --- | --- | --- |
| Open runs per link | 25 | `max_open_runs_per_link` |
| Runs per UTC day per link | 1,000 | `max_runs_per_day_per_link` |
| Paid chat answers per UTC day per link (chat flows with an `agent` or `agent_loop` step, including steps inside subflows) | 200 | `max_paid_chat_answers_per_day_per_link` |

A link over a limit returns HTTP `429` with `{"ok":false,"error":"link_limit_exceeded"}` and a `Retry-After` header. Other links and flows in the same organization are unaffected.

Operators configure per-link values with a signed `PUT /internal/orgs/{orgId}/link-limits` request:

- Each non-null value must be a positive integer.
- `max_open_runs_per_link` must stay below the organization concurrent run quota.
- `max_runs_per_day_per_link` must stay below the organization daily run quota.
- `max_paid_chat_answers_per_day_per_link` must stay at or below the daily run value.
- A `null` value restores the default without re-validating untouched fields.

The response returns the configured values and, under `effective`, the limits currently in force.

Each request enforces the lower of the configured value and one tenth of the matching organization quota (at least 1). The organization monthly run quota counts across all links together, and the paid answer limit never exceeds the effective daily run limit.

Pending runs that never started and are older than 5 minutes are marked `timed_out` before the open-run limit is checked. Runs count against the UTC day they started. A run that fails to start is refunded from that day, and a retried timed-out run must fit within the open-run limit.

## Concurrency, idempotency, and validation

- At most 2 synchronous replies wait at the same time per link and caller address. Additional synchronous requests return HTTP `429` with `sync_ingress_busy`.
- Replaying a chat message or form submission with the same `messageId`, `submissionId`, or `x-idempotency-key` returns the stored reply from `respond_to_webhook` only when the payload matches the original request. Chat checks `message`, `sessionId`, and `metadata`. Forms check `fields`. Authenticated links also check the signed-in user. Any mismatch returns HTTP `409` with `idempotency_conflict`.
- A required `boolean` form field must equal `true`.

## Caller address configuration

Rate limits are counted per caller address. `flows-api` reads the caller address only from a source you configure explicitly.

| Setting | Source |
| --- | --- |
| `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER` | One header that your edge overwrites: `cf-connecting-ip`, `do-connecting-ip`, `true-client-ip`, or `x-real-ip`. |
| `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS` | Number of trusted proxies in front of the API (1 to 16). The API reads the entry that many places from the right of `X-Forwarded-For`. A shorter list yields no address. |
| `x-archway-forwarded-for` with `x-archway-forwarded-signature` | Address signed with `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` (minimum 32 bytes) by a trusted upstream such as Flows Studio. Used only when the signature verifies. Set `ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS` (comma-separated) during key rotation. |

When none of these settings is configured, `flows-api` ignores `cf-connecting-ip`, `x-real-ip`, and `x-forwarded-for`, counts callers by the TCP peer address, and logs one warning at startup. IPv6 callers are grouped by `/64` prefix, and `::ffff:` addresses are treated as IPv4.

| Host | Header to configure |
| --- | --- |
| Cloudflare (proxied) | `cf-connecting-ip` (only when the origin accepts traffic from Cloudflare alone) |
| DigitalOcean App Platform | `do-connecting-ip` (`X-Forwarded-For` carries the ingress server address) |
| Nginx or Caddy reverse proxy | `x-real-ip` (only when the proxy overwrites it from `$remote_addr`) |
