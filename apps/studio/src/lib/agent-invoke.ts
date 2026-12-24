export interface InvokeSnippetInput {
  flowSlug: string;
  origin: string;
  studioOrigin?: string;
  webhookToken?: string;
  formToken?: string;
  chatToken?: string;
  emailAddress?: string;
  revealTokens?: boolean;
}

export interface InvokeSnippets {
  mcpToolCall: string;
  cliCommand: string;
  signedCurl: string;
  handoffCurl: string;
  endpoints: Array<{ label: string; value: string }>;
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const WEBHOOK_TOKEN_PLACEHOLDER = '<webhook-token>';

export function maskToken(token: string): string {
  return `tok_...${token.length > 8 ? token.slice(-4) : '****'}`;
}

export function buildInvokeSnippets(input: InvokeSnippetInput): InvokeSnippets {
  const origin = input.origin.replace(/\/+$/, '');
  const studioOrigin = (input.studioOrigin ?? input.origin).replace(/\/+$/, '');
  const show = (token: string): string => (input.revealTokens === true ? token : maskToken(token));
  const slug = input.flowSlug;

  const mcpToolCall = [
    `curl -X POST ${quote(`${origin}/v1/mcp/agent`)} \\`,
    `  -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d ${quote(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'archway_flows_trigger_run', arguments: { slug, payload: {}, mode: 'async' } },
      }),
    )}`,
  ].join('\n');

  const cliCommand = `archway-flows trigger ${quote(slug)} --api ${quote(origin)} --token "$ARCHWAY_FLOWS_TOKEN" --payload payload.json --mode async`;

  const webhookUrl = `${origin}/v1/ingress/webhooks/${input.webhookToken ? encodeURIComponent(show(input.webhookToken)) : WEBHOOK_TOKEN_PLACEHOLDER}`;
  const signedCurl = [
    `BODY='{}'`,
    `TS=$(date +%s)`,
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$ARCHWAY_WEBHOOK_SECRET" -hex | sed 's/^.* //')`,
    `curl -X POST ${quote(webhookUrl)} \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Archway-Signature: t=$TS,v1=$SIG" \\`,
    `  -d "$BODY"`,
  ].join('\n');

  const handoffCurl = [
    `curl -X POST ${quote(`${origin}/v1/agent-handoffs`)} \\`,
    `  -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d ${quote(
      JSON.stringify({
        targetFlowSlug: slug,
        senderAgent: 'my-agent',
        correlationId: 'handoff-1',
        input: {},
        idempotencyKey: 'handoff-1',
      }),
    )}`,
  ].join('\n');

  const endpoints: Array<{ label: string; value: string }> = [];
  if (input.webhookToken) endpoints.push({ label: 'Webhook URL', value: `${origin}/v1/ingress/webhooks/${encodeURIComponent(show(input.webhookToken))}` });
  if (input.emailAddress) endpoints.push({ label: 'Email address', value: input.emailAddress });
  if (input.formToken) endpoints.push({ label: 'Form URL', value: `${studioOrigin}/forms/${encodeURIComponent(show(input.formToken))}` });
  if (input.chatToken) endpoints.push({ label: 'Chat URL', value: `${studioOrigin}/chat/${encodeURIComponent(show(input.chatToken))}` });
  return { mcpToolCall, cliCommand, signedCurl, handoffCurl, endpoints };
}
