export interface InvokeSnippetInput {
  flowSlug: string;
  origin: string;
  webhookToken?: string;
  formToken?: string;
  chatToken?: string;
  emailAddress?: string;
}

export interface InvokeSnippets {
  mcpToolCall: string;
  cliCommand: string;
  signedCurl: string;
  endpoints: Array<{ label: string; value: string }>;
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export function buildInvokeSnippets(input: InvokeSnippetInput): InvokeSnippets {
  const origin = input.origin.replace(/\/+$/, '');
  const slug = encodeURIComponent(input.flowSlug);
  const mcpToolCall = JSON.stringify(
    { method: 'tools/call', params: { name: 'flows_invoke', arguments: { flow: input.flowSlug, input: {} } } },
    null,
    2,
  );
  const cliCommand = `archway flows run ${quote(input.flowSlug)} --input '{}' --token "$ARCHWAY_FLOWS_TOKEN"`;
  const url = `${origin}/api/flows/v1/flows/${slug}/invoke`;
  const signedCurl = [
    `curl -X POST ${quote(url)} \\`,
    `  -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Archway-Signature: <signing-secret>" \\`,
    `  -d '{}'`,
  ].join('\n');
  const endpoints: Array<{ label: string; value: string }> = [];
  if (input.webhookToken) endpoints.push({ label: 'Webhook URL', value: `${origin}/v1/ingress/webhooks/${encodeURIComponent(input.webhookToken)}` });
  if (input.emailAddress) endpoints.push({ label: 'Email address', value: input.emailAddress });
  if (input.formToken) endpoints.push({ label: 'Form URL', value: `${origin}/forms/${encodeURIComponent(input.formToken)}` });
  if (input.chatToken) endpoints.push({ label: 'Chat URL', value: `${origin}/chat/${encodeURIComponent(input.chatToken)}` });
  return { mcpToolCall, cliCommand, signedCurl, endpoints };
}
