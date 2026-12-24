import '../../wave5b.css';
import { AgentOpsConsole } from '../../components/AgentOpsConsole';
import { ConsoleSignInGate } from '../_components/ConsoleSignInGate';
import { readServerFrameContext } from '../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function AgentsPage() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/agents" />;
  }
  return <AgentOpsConsole />;
}
