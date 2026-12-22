'use client';

import { useEffect, useMemo } from 'react';
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Connection,
} from '@xyflow/react';
import {
  flowToReactFlow,
  isValidPortConnection,
  reactFlowToFlow,
} from '../lib/graph';
import type {
  PaletteItem,
  StudioFlow,
  StudioRunStep,
  ValidationSummary,
} from '../lib/types';
import { FlowNodeCard } from './FlowNodeCard';
import { StickyNoteNode } from './StickyNoteNode';

const nodeTypes = { flow: FlowNodeCard, note: StickyNoteNode };

interface FlowCanvasProps {
  flow: StudioFlow;
  editable: boolean;
  selectedNodeId?: string;
  validation: ValidationSummary;
  steps: readonly StudioRunStep[];
  onChange: (flow: StudioFlow) => void;
  onSelect: (nodeId: string) => void;
  onDropItem: (itemId: string) => void;
  palette?: readonly PaletteItem[];
}

function CanvasInner({
  flow,
  editable,
  selectedNodeId,
  validation,
  steps,
  onChange,
  onSelect,
  onDropItem,
}: FlowCanvasProps) {
  const converted = useMemo(() => flowToReactFlow(flow), [flow]);
  const [nodes, setNodes, onNodesChange] = useNodesState(converted.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(converted.edges);

  const stepsByNode = useMemo(() => {
    const map = new Map<string, StudioRunStep>();
    for (const step of steps) {
      const existing = map.get(step.nodeId);
      if (!existing || (step.attempt ?? 1) >= (existing.attempt ?? 1)) {
        map.set(step.nodeId, step);
      }
    }
    return map;
  }, [steps]);

  useEffect(() => {
    const outgoingNodeIds = new Set(converted.edges.map(edge => edge.source));
    setNodes(
      converted.nodes.map(node => {
        const findings = validation.findingsByNode.get(node.id) ?? [];
        const step = stepsByNode.get(node.id);
        return {
          ...node,
          selected: selectedNodeId === node.id,
          data: {
            ...node.data,
            isTerminal: !outgoingNodeIds.has(node.id),
            errorCount: findings.filter(finding => finding.severity === 'error').length,
            warningCount: findings.filter(finding => finding.severity === 'warning').length,
            pinned: Object.hasOwn(flow.pinData ?? {}, node.id),
            runStatus: step?.status,
            durationMs: step?.durationMs,
            receiptId: step?.receiptId,
          },
        };
      }),
    );
    setEdges(
      converted.edges.map(edge => ({
        ...edge,
        label: edge.sourceHandle && edge.sourceHandle !== 'out' ? edge.sourceHandle : undefined,
      })),
    );
  }, [converted, flow.pinData, validation, stepsByNode, selectedNodeId, setNodes, setEdges]);

  function handleConnect(connection: Connection) {
    if (!editable || !isValidPortConnection(connection, flow)) return;
    const nextEdges = addEdge(connection, edges);
    setEdges(nextEdges);
    onChange(reactFlowToFlow(nodes, nextEdges, flow));
  }

  return (
    <div
      className="studio-canvas"
      onDragOver={event => {
        if (editable) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={event => {
        event.preventDefault();
        const itemId = event.dataTransfer.getData('application/flows-palette');
        if (editable && itemId) onDropItem(itemId);
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodesDraggable={editable}
        nodesConnectable={editable}
        elementsSelectable
        onConnect={handleConnect}
        isValidConnection={connection => isValidPortConnection(connection as Connection, flow)}
        onNodeClick={(_, node) => onSelect(node.id)}
        onPaneClick={() => onSelect('')}
        onNodeDragStop={(_, node) => {
          if (!editable) return;
          const nextNodes = nodes.map(entry =>
            entry.id === node.id ? { ...entry, position: node.position } : entry,
          );
          onChange(reactFlowToFlow(nextNodes, edges, flow, { persistPositions: true }));
        }}
        onBeforeDelete={async ({ nodes: deletedNodes, edges: deletedEdges }) => ({
          nodes: deletedNodes.filter(node => node.data.isTrigger !== true),
          edges: deletedEdges,
        })}
        onDelete={({ nodes: deletedNodes, edges: deletedEdges }) => {
          if (!editable) return;
          const deleted = new Set(deletedNodes.filter(node => node.data.isTrigger !== true).map(node => node.id));
          const deletedEdgeIds = new Set(deletedEdges.map(edge => edge.id));
          if (!deleted.size && !deletedEdgeIds.size) return;
          const remainingNodes = nodes.filter(node => !deleted.has(node.id) || node.data.isTrigger === true);
          const remainingEdges = edges.filter(edge => !deletedEdgeIds.has(edge.id) && !deleted.has(edge.source) && !deleted.has(edge.target));
          onChange(reactFlowToFlow(remainingNodes, remainingEdges, flow));
          if (selectedNodeId && deleted.has(selectedNodeId)) onSelect('');
        }}
        deleteKeyCode={editable ? ['Backspace', 'Delete'] : null}
        fitView
      >
        <Background gap={20} size={1} />
        <Controls />
        <MiniMap
          nodeColor={() => 'var(--studio-node-border)'}
          maskColor="var(--studio-canvas-bg)"
        />
      </ReactFlow>
    </div>
  );
}

export function FlowCanvas(props: FlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
