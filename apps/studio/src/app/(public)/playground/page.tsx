import type { Metadata } from 'next';
import { MigrationPlayground } from '../../../components/MigrationPlayground';
import { evaluatePlaygroundWorkflow } from '../../../lib/playground-engine';
import { PLAYGROUND_SAMPLES } from '../../../lib/playground-samples';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Migration Playground | Archway Flows',
  description:
    'Translate Shopify Flow (.flow) and n8n (.json) workflows into hash-pinned Archway Flows with stateless server-side validation and zero-write simulation.',
};

export default async function PublicPlaygroundPage() {
  const defaultSample = PLAYGROUND_SAMPLES[0]!;
  const initialOutcome = await evaluatePlaygroundWorkflow({
    format: 'auto',
    source: defaultSample.source,
    triggerInputJson: defaultSample.triggerInputJson,
    ignorePins: false,
  });

  return (
    <MigrationPlayground
      initialSampleId={defaultSample.id}
      initialResult={initialOutcome.body}
    />
  );
}
