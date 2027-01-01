import type { StudioFlow } from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns true when a flow node is stamped as an unresolved migration placeholder
 * (either top-level or inside `node.config`) and must be replaced or removed before publishing.
 */
export function isMigrationPlaceholderNode(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (node.migrationPlaceholder === true || node.placeholder === true) return true;
  if (isRecord(node.config)) {
    return node.config.migrationPlaceholder === true || node.config.placeholder === true;
  }
  return false;
}

export function suggestedMigrationConnectTool(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (typeof node.suggestedConnectTool === 'string' && node.suggestedConnectTool.trim()) {
    return node.suggestedConnectTool.trim();
  }
  if (
    isRecord(node.config) &&
    typeof node.config.suggestedConnectTool === 'string' &&
    node.config.suggestedConnectTool.trim()
  ) {
    return node.config.suggestedConnectTool.trim();
  }
  return undefined;
}

export interface MigrationPlaceholderLocation {
  readonly node: Record<string, unknown>;
  readonly nodeId: string;
  readonly ownerId: string;
  readonly path: string;
  readonly title: string;
  readonly suggestedConnectTool?: string;
}

/**
 * Recursively locates every unresolved migration placeholder node in a flow
 * (including nodes nested inside `for_each` bodies, `parallel` branches, and inline `subflow` definitions).
 */
export function findMigrationPlaceholderNodes(
  definition: Pick<StudioFlow, 'nodes'> | { readonly nodes?: unknown } | null | undefined,
): MigrationPlaceholderLocation[] {
  const found: MigrationPlaceholderLocation[] = [];
  const rawNodes = definition && Array.isArray(definition.nodes) ? definition.nodes : [];

  const visitList = (list: readonly unknown[], basePath: string, ownerId: string | undefined, depth: number): void => {
    if (depth > 8) return;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!isRecord(entry)) continue;
      const nodeId = typeof entry.id === 'string' ? entry.id : '';
      const currentOwner = ownerId ?? nodeId;
      const currentPath = `${basePath}.${index}`;

      if (isMigrationPlaceholderNode(entry)) {
        const title =
          typeof entry.title === 'string' && entry.title.trim()
            ? entry.title.trim()
            : typeof entry.name === 'string' && entry.name.trim()
              ? entry.name.trim()
              : nodeId || `Step ${index + 1}`;
        const suggested = suggestedMigrationConnectTool(entry);
        found.push({
          node: entry,
          nodeId: nodeId || currentOwner,
          ownerId: currentOwner || nodeId,
          path: currentPath,
          title,
          ...(suggested ? { suggestedConnectTool: suggested } : {}),
        });
      }

      if (Array.isArray(entry.body)) {
        visitList(entry.body, `${currentPath}.body`, currentOwner, depth + 1);
      } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        visitList(entry.body.nodes, `${currentPath}.body.nodes`, currentOwner, depth + 1);
      }
      if (isRecord(entry.definition) && Array.isArray(entry.definition.nodes)) {
        visitList(entry.definition.nodes, `${currentPath}.definition.nodes`, currentOwner, depth + 1);
      }
      if (Array.isArray(entry.nodes)) {
        visitList(entry.nodes, `${currentPath}.nodes`, currentOwner, depth + 1);
      }
      if (Array.isArray(entry.branches)) {
        for (let branchIdx = 0; branchIdx < entry.branches.length; branchIdx += 1) {
          const branch = entry.branches[branchIdx];
          if (Array.isArray(branch)) {
            visitList(branch, `${currentPath}.branches.${branchIdx}`, currentOwner, depth + 1);
          } else if (isRecord(branch) && Array.isArray(branch.nodes)) {
            visitList(branch.nodes, `${currentPath}.branches.${branchIdx}.nodes`, currentOwner, depth + 1);
          }
        }
      }
    }
  };

  visitList(rawNodes, '$.nodes', undefined, 0);
  return found;
}
