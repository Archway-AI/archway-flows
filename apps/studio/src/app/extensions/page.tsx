import { ExtensionsDirectory } from '../_components/DirectoryPages';
import { readStudioRuntimeConfig } from '../../lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function Page() {
  const { apiEnabled } = readStudioRuntimeConfig();
  return <ExtensionsDirectory apiEnabled={apiEnabled} />;
}
