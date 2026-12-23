'use client';

import { ExtensionRegistry } from '@archwayai/flows-extensions';
import { useCallback, useMemo } from 'react';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { ExtensionManifest } from '../../lib/types';
import { ResourceView, useResource } from './resource';

ensureBrowserBuffer();

export function AppStepsPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listExtensions(), [dataSource]),
  );

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Registered estate manifests, operations, pickers, and pinned schema hashes.
      </p>

      <ResourceView value={resource} retry={retry}>
        {(manifests: ExtensionManifest[]) => {
          if (!manifests.length) {
            return (
              <div className="studio-empty">
                <p>No extensions are registered.</p>
                <button type="button" className="studio-button" onClick={retry}>
                  Refresh catalog
                </button>
              </div>
            );
          }

          const registry = new ExtensionRegistry();
          manifests.forEach(manifest => registry.register(manifest));
          const descriptors = registry.exportConnectToolDescriptors();

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Extension</th>
                    <th>Kind</th>
                    <th>Operation</th>
                    <th>Schema hash</th>
                  </tr>
                </thead>
                <tbody>
                  {manifests.flatMap(manifest =>
                    (['triggers', 'queries', 'actions', 'pickers'] as const).flatMap(kind =>
                      manifest[kind].map(item => (
                        <tr key={`${manifest.appSlug}-${item.id}`}>
                          <td>{manifest.title}</td>
                          <td>{kind}</td>
                          <td>
                            <strong>{item.title}</strong>
                            <p className="studio-muted mono">{item.id}</p>
                          </td>
                          <td className="mono studio-hash-cell">
                            {'toolOrOperation' in item
                              ? descriptors[item.connectToolName ?? item.toolOrOperation]
                                  ?.schemaHash ?? 'Not pinned'
                              : 'Not applicable'}
                          </td>
                        </tr>
                      )),
                    ),
                  )}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}
