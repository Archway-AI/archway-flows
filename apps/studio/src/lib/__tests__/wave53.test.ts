import { describe, expect, it } from 'vitest';
import { PureTsFlowValidator, canonicalizeJson, validateFlowDefinition } from '@archwayai/flows-config';
import { TOP25_CONNECTOR_PACK, TOP25_STARTER_TEMPLATES, exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { replaceTriggerType, resolveWorkspaceConnectTools } from '../../components/FlowsStudioWorkspace';
import { flowToReactFlow, reactFlowToFlow } from '../graph';
import { buildNodePalette, buildTop25ConnectorPaletteItems, createNodeFromPaletteItem } from '../palette';
import { buildConnectPollTriggerNode, buildPollArgsSchema, inferPollToolConfig, isPollableConnectTool } from '../poll-config';
import { createStandaloneDataSource, getStudioTemplate, listAllStudioTemplates } from '../standalone-catalog';
import { validateStudioFlow } from '../validation';
import type { StudioFlow, StudioNode } from '../types';
import { computeUpstreamPaths } from '../upstream-schema';

describe('Wave 5.3 Studio trigger palette, upstream schema pills, and Top-25 templates', () => {
  it('exposes poll, form, and chat triggers with strictly valid defaults and clean trigger switching', () => {
    const palette = buildNodePalette([], resolveWorkspaceConnectTools());
    for (const triggerType of ['poll', 'form', 'chat'] as const) {
      const item = palette.find(entry => entry.category === 'Triggers' && entry.type === triggerType);
      expect(item, `missing ${triggerType} trigger in palette`).toBeDefined();
      const triggerNode = createNodeFromPaletteItem(item!, `start_${triggerType}`);
      const flow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: `studio-${triggerType}-check`,
        title: `Studio ${triggerType} Check`,
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: triggerNode,
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: triggerNode.id, port: 'out', to: 'done' }],
      };
      const result = validateFlowDefinition(flow, { strict: true });
      expect(result.ok, JSON.stringify(result.findings)).toBe(true);
    }

    // Switching schedule -> poll must clear cron so cron + intervalSec never collide
    const scheduleTrigger: StudioNode = {
      id: 'start',
      type: 'schedule',
      cron: '*/5 * * * *',
      timezone: 'UTC',
    };
    const pollItem = palette.find(entry => entry.category === 'Triggers' && entry.type === 'poll')!;
    const switched = replaceTriggerType(scheduleTrigger, pollItem);
    expect(switched.type).toBe('poll');
    expect(switched.cron).toBeUndefined();
    expect(switched.intervalSec).toBe(300);
    const switchedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'switched-poll-check',
      title: 'Switched Poll Check',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: switched,
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: switched.id, port: 'out', to: 'done' }],
    };
    expect(validateFlowDefinition(switchedFlow, { strict: true }).ok).toBe(true);

    // M10: switching form -> chat clears incompatible filter and title
    const formWithFilter: StudioNode = {
      id: 'start',
      type: 'form',
      title: 'Support Intake',
      filter: { op: 'eq', path: 'fields.priority', value: 'urgent' },
      fields: [{ name: 'priority', label: 'Priority', type: 'string' }],
    };
    const chatItem = palette.find(entry => entry.category === 'Triggers' && entry.type === 'chat')!;
    const switchedToChat = replaceTriggerType(formWithFilter, chatItem);
    expect(switchedToChat.type).toBe('chat');
    expect(switchedToChat.filter).toBeUndefined();
    expect(switchedToChat.title).toBeUndefined();

    // M8a: curated read-only Connect tools preserve sideEffects='none' in live palette
    const stripeReadPalette = palette.find(entry => entry.toolName === 'stripe_list_disputes');
    expect(stripeReadPalette?.sideEffects).toBe('none');
    const curatedConnectItems = palette.filter(entry => entry.category === 'Connect tools');
    expect(curatedConnectItems.filter(entry => entry.sideEffects !== 'non_idempotent').length).toBeGreaterThanOrEqual(35);

    const top25Items = buildTop25ConnectorPaletteItems();
    expect(top25Items.length).toBe(exportTop25ConnectTools().length);
    expect(top25Items.every(item => item.schemaHash?.startsWith('sha256:'))).toBe(true);

    const defaultTools = resolveWorkspaceConnectTools();
    expect(defaultTools.length).toBe(exportTop25ConnectTools().length);
  });

  it('derives typed upstream Data-Pill paths and preserves declared integer types over dedupeKeyPath fallback', () => {
    const top25Tools = exportTop25ConnectTools();
    const stripePoll = TOP25_STARTER_TEMPLATES.find(t => t.slug === 'stripe-dispute-poll-triage')!.definition as StudioFlow;
    const pollPaths = computeUpstreamPaths(stripePoll, 'check_high_amount', [], [], top25Tools);
    expect(pollPaths.some(p => p.group === 'typed' && p.path === 'trigger.dispute_id')).toBe(true);
    expect(pollPaths.some(p => p.group === 'typed' && p.path === 'trigger.amount_cents')).toBe(true);

    const ghPrTool = top25Tools.find(t => t.name === 'github_list_pull_requests')!;
    const ghPollFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'gh-pr-poll-types',
      title: 'GitHub PR Poll Types',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_prs',
        type: 'poll',
        intervalSec: 300,
        source: { kind: 'connect_tool', tool: ghPrTool.name, schemaHash: ghPrTool.schemaHash, sideEffects: 'none' },
        itemsPath: 'pull_requests',
        dedupeKeyPath: 'number',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_prs', port: 'out', to: 'done' }],
    };
    const ghPaths = computeUpstreamPaths(ghPollFlow, 'done', [], [], top25Tools);
    const numberPill = ghPaths.find(p => p.group === 'typed' && p.path === 'trigger.number');
    expect(numberPill?.type).toBe('integer');

    const formFlow = TOP25_STARTER_TEMPLATES.find(t => t.slug === 'support-intake-form-routing')!.definition as StudioFlow;
    const formPaths = computeUpstreamPaths(formFlow, 'open_linear', [], [], top25Tools);
    expect(formPaths.some(p => p.group === 'typed' && p.path === 'trigger.submissionId')).toBe(true);
    expect(formPaths.some(p => p.group === 'typed' && p.path === 'trigger.fields.summary')).toBe(true);
    expect(formPaths.some(p => p.group === 'typed' && p.path === 'trigger.fields.priority')).toBe(true);

    const chatFlow = TOP25_STARTER_TEMPLATES.find(t => t.slug === 'ops-assistant-chat-triage')!.definition as StudioFlow;
    const chatPaths = computeUpstreamPaths(chatFlow, 'lookup_order', [], [], top25Tools);
    expect(chatPaths.some(p => p.group === 'typed' && p.path === 'trigger.sessionId')).toBe(true);
    expect(chatPaths.some(p => p.group === 'typed' && p.path === 'trigger.message')).toBe(true);
    expect(chatPaths.some(p => p.group === 'typed' && p.path === 'trigger.metadata')).toBe(true);
  });

  it('exposes Top-25 starter templates in directory/API helpers and standalone data source with lossless round-trip', async () => {
    const ds = createStandaloneDataSource();
    const allTemplates = await ds.listTemplates!();
    const directoryTemplates = listAllStudioTemplates();
    expect(directoryTemplates.length).toBe(allTemplates.length);
    for (const template of TOP25_STARTER_TEMPLATES) {
      expect(allTemplates.some(t => t.slug === template.slug)).toBe(true);
      expect(getStudioTemplate(template.slug)?.slug).toBe(template.slug);
      const original = template.definition as StudioFlow;
      const rf = flowToReactFlow(original);
      const restored = reactFlowToFlow(rf.nodes, rf.edges, original);
      expect(canonicalizeJson(restored)).toBe(canonicalizeJson(original));
    }
  });

  it('infers required dedupe keys, cursor pairs, and valid static poll args across all Top-25 polling tools', () => {
    const allTools = exportTop25ConnectTools();
    const toolSchemas = new Map(
      allTools.map(tool => [
        tool.name,
        {
          name: tool.name,
          schemaHash: tool.schemaHash,
          inputSchema: tool.inputSchema,
          readOnly: tool.annotations.readOnlyHint === true && tool.annotations.destructiveHint !== true && tool.sideEffects === 'none',
        },
      ]),
    );
    const validator = new PureTsFlowValidator({ strict: true, toolSchemas });
    const baseTrigger: StudioNode = { id: 'poll_start', type: 'poll', intervalSec: 300 };

    // Every polling-capable connector read-only collection tool must generate a strictly valid poll definition
    const pollingTools = allTools.filter(tool => {
      const connector = TOP25_CONNECTOR_PACK.find(c => c.slug === tool.connectorSlug);
      if (!connector?.supportsPolling || !tool.annotations.readOnlyHint) return false;
      if (/_get_/.test(tool.name) && !/_data$/.test(tool.name)) return false;
      const outProps = (tool.outputSchema as { properties?: Record<string, { type?: string; items?: { type?: string } }> }).properties ?? {};
      return Object.values(outProps).some(prop => prop?.type === 'array' && prop.items?.type === 'object');
    });
    expect(pollingTools.length).toBeGreaterThanOrEqual(14);

    for (const tool of pollingTools) {
      const built = buildConnectPollTriggerNode(baseTrigger, tool);
      const flow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: `poll-${tool.connectorSlug.replaceAll('_', '-')}`,
        title: `Poll ${tool.name}`,
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: built,
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: built.id, port: 'out', to: 'done' }],
      };
      const validation = validator.validateFlow(flow);
      expect(validation.ok, `${tool.name}: ${JSON.stringify(validation.findings)}`).toBe(true);
    }

    // H9-M: Slack selects required ts (not optional user_id) and seeds required channel arg
    const slackTool = allTools.find(t => t.name === 'slack_list_channel_messages')!;
    const slackInferred = inferPollToolConfig(slackTool);
    expect(slackInferred.itemsPath).toBe('messages');
    expect(slackInferred.dedupeKeyPath).toBe('ts');
    expect(slackInferred.cursorParam).toBe('cursor');
    expect(slackInferred.cursorPath).toBe('next_cursor');
    expect(slackInferred.defaultArgs.channel).toBe('#general');
    const slackArgsSchema = buildPollArgsSchema(slackTool, slackInferred.cursorParam);
    expect(slackArgsSchema?.properties?.channel).toBeDefined();
    expect(slackArgsSchema?.properties?.cursor).toBeUndefined();

    // GitHub selects required number and seeds required repo arg; editable via buildPollArgsSchema
    const ghTool = allTools.find(t => t.name === 'github_list_pull_requests')!;
    const ghInferred = inferPollToolConfig(ghTool);
    expect(ghInferred.itemsPath).toBe('pull_requests');
    expect(ghInferred.dedupeKeyPath).toBe('number');
    expect(ghInferred.defaultArgs.repo).toBe('owner/repo');
    const ghArgsSchema = buildPollArgsSchema(ghTool, ghInferred.cursorParam);
    expect(ghArgsSchema?.properties?.repo).toBeDefined();
    expect(ghArgsSchema?.properties?.cursor).toBeUndefined();

    // Non-polling single-record tools (e.g. shopify_get_order) are excluded from poll tool picker and never leave stale itemsPath
    const singleGetTool = allTools.find(t => t.name === 'shopify_get_order')!;
    const shopifyListTool = allTools.find(t => t.name === 'shopify_list_orders')!;
    expect(isPollableConnectTool(shopifyListTool)).toBe(true);
    expect(isPollableConnectTool(singleGetTool)).toBe(false);
    expect(allTools.filter(isPollableConnectTool).length).toBe(pollingTools.length);
    const listBuilt = buildConnectPollTriggerNode(baseTrigger, shopifyListTool);
    expect(listBuilt.itemsPath).toBe('orders');
    const switchedToSingle = buildConnectPollTriggerNode(listBuilt, singleGetTool);
    expect(switchedToSingle.itemsPath).toBeUndefined();
    expect(switchedToSingle.dedupeKeyPath).toBeUndefined();

    // Root-array outputSchema infers itemsPath='$' and required dedupeKeyPath
    const rootArrayTool = {
      name: 'custom_root_array_feed',
      description: 'Returns a root array of events',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'array',
        items: {
          type: 'object',
          properties: { event_id: { type: 'string' }, note: { type: 'string' } },
          required: ['event_id'],
          additionalProperties: false,
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    expect(isPollableConnectTool(rootArrayTool)).toBe(true);
    const rootBuilt = buildConnectPollTriggerNode(baseTrigger, rootArrayTool);
    expect(rootBuilt.itemsPath).toBe('$');
    expect(rootBuilt.dedupeKeyPath).toBe('event_id');
    const rootCheck = validateStudioFlow(
      {
        schema: 'archway.flows.definition.v1',
        slug: 'root-array-poll',
        title: 'Root Array Poll',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: rootBuilt,
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: rootBuilt.id, port: 'out', to: 'done' }],
      },
      [rootArrayTool],
    );
    expect(rootCheck.ok, JSON.stringify(rootCheck.findings)).toBe(true);

    // Required cursor or integer offset must NOT be inferred as cursorParam; generated flow passes Studio validation
    for (const tool of [
      {
        name: 'req_cursor_tool',
        description: 'Has required cursor',
        inputSchema: { type: 'object', properties: { cursor: { type: 'string', minLength: 1 } }, required: ['cursor'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }, next_cursor: { type: 'string' } }, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      {
        name: 'int_offset_tool',
        description: 'Has integer offset',
        inputSchema: { type: 'object', properties: { offset: { type: 'integer', minimum: 0 } }, required: [], additionalProperties: false },
        outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }, next_cursor: { type: 'string' } }, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      {
        name: 'const_cursor_tool',
        description: 'Has numeric const input cursor and boolean const output cursor',
        inputSchema: { type: 'object', properties: { cursor: { const: 3 } }, required: [], additionalProperties: false },
        outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }, next_cursor: { const: false } }, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      {
        name: 'max_len_zero_cursor_tool',
        description: 'Has maxLength 0 output cursor and infeasible const input cursor',
        inputSchema: { type: 'object', properties: { cursor: { type: 'string', const: 'ab', minLength: 5 } }, required: [], additionalProperties: false },
        outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }, next_cursor: { type: 'string', maxLength: 0 } }, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
    ]) {
      const built = buildConnectPollTriggerNode(baseTrigger, tool);
      expect((built.source as Record<string, unknown>).cursorParam).toBeUndefined();
      expect(built.cursorPath).toBeUndefined();
      const check = validateStudioFlow(
        {
          schema: 'archway.flows.definition.v1',
          slug: `poll-${tool.name.replaceAll('_', '-')}`,
          title: tool.name,
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: built,
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: built.id, port: 'out', to: 'done' }],
        },
        [tool],
      );
      expect(check.ok, `${tool.name}: ${JSON.stringify(check.findings)}`).toBe(true);
    }

    const emptyIdFallbackTool = {
      name: 'empty_id_fallback_tool',
      description: 'Prefers valid uuid when id is restricted to empty string',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', enum: [''] },
                uuid: { type: 'string', minLength: 1 },
              },
              required: ['id', 'uuid'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const fallbackBuilt = buildConnectPollTriggerNode(baseTrigger, emptyIdFallbackTool);
    expect(fallbackBuilt.dedupeKeyPath).toBe('uuid');
    const fallbackCheck = validateStudioFlow(
      {
        schema: 'archway.flows.definition.v1',
        slug: 'poll-empty-id-fallback',
        title: 'Fallback Poll',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: fallbackBuilt,
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: fallbackBuilt.id, port: 'out', to: 'done' }],
      },
      [emptyIdFallbackTool],
    );
    expect(fallbackCheck.ok, JSON.stringify(fallbackCheck.findings)).toBe(true);

    const untypedMetaBeforeArrayTool = {
      name: 'untyped_meta_before_array_tool',
      description: 'Prefers declared items array over untyped metadata and guaranteed uuid over nullable id',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          metadata: {},
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: ['string', 'null'] },
                uuid: { type: 'string', minLength: 1 },
              },
              required: ['id', 'uuid'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const untypedMetaBuilt = buildConnectPollTriggerNode(baseTrigger, untypedMetaBeforeArrayTool);
    expect(untypedMetaBuilt.itemsPath).toBe('items');
    expect(untypedMetaBuilt.dedupeKeyPath).toBe('uuid');
    const untypedMetaCheck = validateStudioFlow(
      {
        schema: 'archway.flows.definition.v1',
        slug: 'poll-untyped-meta-array',
        title: 'Untyped Meta Array Poll',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: untypedMetaBuilt,
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: untypedMetaBuilt.id, port: 'out', to: 'done' }],
      },
      [untypedMetaBeforeArrayTool],
    );
    expect(untypedMetaCheck.ok, JSON.stringify(untypedMetaCheck.findings)).toBe(true);

    const untypedSingleRecordTool = {
      name: 'untyped_single_record_tool',
      description: 'Single record tool with untyped metadata is not pollable',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object', properties: { id: { type: 'string' }, metadata: {} }, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    expect(isPollableConnectTool(untypedSingleRecordTool)).toBe(false);

    const linearTool = allTools.find(t => t.name === 'linear_list_triage_issues')!;
    expect(buildConnectPollTriggerNode(baseTrigger, linearTool).dedupeKeyPath).toBe('issue_id');

    const constKindVsNullableIdTool = {
      name: 'const_kind_vs_nullable_id_tool',
      description: 'Fails closed instead of guessing nullable id, singleton fields, or non-ID label',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          warnings: { type: 'array', items: { type: 'string' } },
          items: {
            type: ['array'],
            items: {
              type: 'object',
              properties: {
                kind: { const: 'order' },
                status: { type: 'string', enum: ['open'] },
                label: { type: 'string', minLength: 1 },
                id: { type: ['string', 'null'] },
              },
              required: ['kind', 'status', 'label', 'id'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const constKindBuilt = buildConnectPollTriggerNode(baseTrigger, constKindVsNullableIdTool);
    expect(constKindBuilt.itemsPath).toBe('items');
    expect(constKindBuilt.dedupeKeyPath).toBeUndefined();

    const unrestrictedIdVsMinLenUuidTool = {
      name: 'unrestricted_id_vs_minlen_uuid_tool',
      description: 'Prefers guaranteed non-empty uuid over unrestricted string id',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                uuid: { type: 'string', minLength: 1 },
              },
              required: ['id', 'uuid'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const minLenBuilt = buildConnectPollTriggerNode(baseTrigger, unrestrictedIdVsMinLenUuidTool);
    expect(minLenBuilt.dedupeKeyPath).toBe('uuid');

    const parentIdAndWarningsTool = {
      name: 'parent_id_and_warnings_tool',
      description: 'Prefers primary nonempty id over parent order_id, record array over object warnings, and skips string arrays with properties',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          bad_strings: { type: 'array', items: { type: 'string', properties: { id: { type: 'string' } } } },
          warnings: {
            type: ['array'],
            items: {
              type: 'object',
              properties: { message: { type: 'string', minLength: 1 } },
              required: ['message'],
              additionalProperties: false,
            },
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                order_id: { type: 'integer' },
                key: { enum: [1, '1'] },
                id: { type: 'string', minLength: 1 },
              },
              required: ['order_id', 'key', 'id'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const parentBuilt = buildConnectPollTriggerNode(baseTrigger, parentIdAndWarningsTool);
    expect(parentBuilt.itemsPath).toBe('items');
    expect(parentBuilt.dedupeKeyPath).toBe('id');
    expect(
      validateStudioFlow(
        {
          schema: 'archway.flows.definition.v1',
          slug: 'poll-parent-warnings',
          title: 'Parent Warnings Poll',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: parentBuilt,
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: parentBuilt.id, port: 'out', to: 'done' }],
        },
        [parentIdAndWarningsTool],
      ).ok,
    ).toBe(true);

    const optionalIdVsRequiredGuidTool = {
      name: 'optional_id_vs_required_guid_tool',
      description: 'Prefers required nonempty guid over optional string id',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                guid: { type: 'string', format: 'uuid', minLength: 1 },
              },
              required: ['guid'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    const guidBuilt = buildConnectPollTriggerNode(baseTrigger, optionalIdVsRequiredGuidTool);
    expect(guidBuilt.dedupeKeyPath).toBe('guid');

    const failClosedMatrix: Array<{
      name: string;
      outputSchema: Record<string, unknown>;
      expectedItemsPath: string | undefined;
      expectedDedupeKey: string | undefined;
    }> = [
      {
        name: 'opt_id_vs_req_title_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string', minLength: 1 } }, required: ['title'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'opt_id_vs_req_customer_id_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, customer_id: { type: 'string', minLength: 1 } }, required: ['customer_id'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'opt_uuid_vs_req_status_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { uuid: { type: 'string', minLength: 1 }, status: { type: 'string', enum: ['open', 'closed'] } }, required: ['status'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'opt_id_vs_req_serial_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, serial: { type: 'string', minLength: 1 } }, required: ['serial'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'unrestricted_id_vs_nonempty_event_id_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, event_id: { type: 'string', minLength: 1 } }, required: ['id', 'event_id'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_id_vs_order_id_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: ['string', 'null'] }, order_id: { type: 'integer' } }, required: ['id', 'order_id'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'diagnostic_warnings_and_errors_excluded',
        outputSchema: {
          type: 'object',
          properties: {
            warnings: { type: 'array', items: { type: 'object', properties: { request_id: { type: 'string', minLength: 1 } }, required: ['request_id'] } },
            errors: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
            items: { type: 'array', items: { type: 'object', properties: { sku: { type: 'string', minLength: 1 } }, required: ['sku'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_int_singleton_yields_to_event_id',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: ['integer', 'null'], minimum: 1, maximum: 1 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'enum_exclusive_and_multiple_of_singletons',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'integer', enum: [0, 1], exclusiveMinimum: 0 },
                  uuid: { type: 'integer', enum: [2, 3], exclusiveMaximum: 3 },
                  guid: { type: 'integer', enum: [3, 5, 7], multipleOf: 5 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'uuid', 'guid', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'draft4_bool_ex_min_enum_singleton',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'integer', enum: [1, 2], minimum: 1, exclusiveMinimum: true },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'draft4_bool_ex_max_enum_singleton',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'integer', enum: [1, 2], maximum: 2, exclusiveMaximum: true },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'pattern_constrained_primary_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  id: { type: 'string', pattern: '^order$' },
                  identifier: { type: 'string', minLength: 1, maxLength: 5, pattern: '^orders?$' },
                },
                required: ['order_id', 'id', 'identifier'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'explicit_empty_required_excludes_optional_arrays',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string' } }, required: ['event_id'] } },
            users: { type: 'array', items: { type: 'object', properties: { identifier: { type: 'string', minLength: 1 } }, required: ['identifier'] } },
          },
          required: [],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_secondary_vs_unrestricted_domain_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  identifier: { type: 'string', minLength: 1, pattern: '^order$' },
                },
                required: ['order_id', 'identifier'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_alt_key_vs_unrestricted_domain_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  key: { type: 'string', minLength: 1, maxLength: 1, pattern: '^(?:a|bb)$' },
                },
                required: ['order_id', 'key'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_primary_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'string', minLength: 1, pattern: '^evt_[0-9]+$' } },
                required: ['id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string' } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'optional_patterned_primary_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  event_id: { type: 'string', minLength: 1 },
                  id: { type: 'string', pattern: '^evt_[0-9]+$' },
                },
                required: ['event_id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string' } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_primary_and_unrestricted_uuid_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', minLength: 1, pattern: '^evt_[0-9]+$' },
                  uuid: { type: 'string' },
                },
                required: ['id', 'uuid'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_domain_and_unrestricted_fallback_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  event_id: { type: 'string', minLength: 1, pattern: '^evt_[0-9]+$' },
                  parent_id: { type: 'string' },
                },
                required: ['event_id', 'parent_id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'unrestricted_primary_and_opaque_domain_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  event_id: { type: 'string', minLength: 1, pattern: '^evt_[0-9]+$' },
                },
                required: ['id', 'event_id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'opaque_secondary_and_unrestricted_domain_multi_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  identifier: { type: 'string', minLength: 1, pattern: '^evt_[0-9]+$' },
                },
                required: ['order_id', 'identifier'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'large_step_2e12_exclusive_min_not_singleton',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'number', exclusiveMinimum: -1, maximum: 2_000_000_000_000, multipleOf: 2_000_000_000_000 },
                  order_id: { type: 'string' },
                },
                required: ['id', 'order_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'id',
      },
      {
        name: 'large_step_2e12_min_1_is_singleton',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'number', minimum: 1, maximum: 2_000_000_000_000, multipleOf: 2_000_000_000_000 },
                  order_id: { type: 'string' },
                },
                required: ['id', 'order_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'order_id',
      },
      {
        name: 'item_level_allof_combinator_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'string', minLength: 1 } },
                required: ['id'],
                allOf: [{ properties: { id: { pattern: '^order$' } } }],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'sole_nullable_object_items_not_auto_selected',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: ['object', 'null'], properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
          },
          required: ['items'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'two_unrestricted_arrays_fail_closed',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string' } }, required: ['event_id'] } },
            users: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
          },
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'unrestricted_domain_vs_guaranteed_secondary_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string' },
                  identifier: { type: 'string', minLength: 1 },
                },
                required: ['order_id', 'identifier'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'two_keyed_guaranteed_arrays_fail_closed',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } },
            users: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
          },
          required: ['events', 'users'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'required_events_beats_optional_and_nullable_rel',
        outputSchema: {
          type: 'object',
          properties: {
            optional_rel: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
            nullable_item_rel: { type: 'array', items: { type: ['object', 'null'], properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } },
          },
          required: ['events', 'nullable_item_rel'],
        },
        expectedItemsPath: 'events',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'unrestricted_id_array_vs_guaranteed_events_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            unrestricted_rel: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } },
          },
          required: ['events', 'unrestricted_rel'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_domain_with_unrestricted_fallback_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  event_id: { type: ['string', 'null'] },
                  identifier: { type: 'string' },
                },
                required: ['event_id', 'identifier'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_domain_with_unrestricted_id_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  event_id: { type: ['string', 'null'] },
                  id: { type: 'string' },
                },
                required: ['event_id', 'id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_secondary_with_unrestricted_domain_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  identifier: { type: ['string', 'null'] },
                  order_id: { type: 'string' },
                },
                required: ['identifier', 'order_id'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'pattern_properties_identity_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  uuid: { type: 'string' },
                },
                patternProperties: {
                  '^id$': { minLength: 1, pattern: '^evt_[0-9]+$' },
                },
                required: ['id', 'uuid'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'open_untyped_item_array_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: { type: 'object' },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'undeclared_required_id_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: { label: { type: 'string' } },
                required: ['id', 'label'],
              },
            },
            related_orders: {
              type: 'array',
              items: {
                type: 'object',
                properties: { order_id: { type: 'string', minLength: 1 } },
                required: ['order_id'],
              },
            },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'fixed_number_exclusive_singletons',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'number', minimum: 2, maximum: 2 },
                  uuid: { type: 'integer', exclusiveMinimum: 0, exclusiveMaximum: 2 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'uuid', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'mixed_string_int_max_len_zero_singleton_excluded',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: ['string', 'integer'], maxLength: 0, minimum: 1, maximum: 1 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['id', 'event_id'],
              },
            },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'isolated_mixed_enum_singleton_excluded',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { key: { enum: [1, '1'] } }, required: ['key'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'owner_id_and_generic_serial_not_guessed',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { owner_id: { type: 'string', minLength: 1 }, serial: { type: 'string', minLength: 1 } }, required: ['owner_id', 'serial'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_array_and_metadata_excluded_strict_keyed_wins',
        outputSchema: {
          type: 'object',
          properties: {
            metadata: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
            other: { type: ['array', 'null'], items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
            facets: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } },
          },
        },
        expectedItemsPath: 'events',
        expectedDedupeKey: 'event_id',
      },
      {
        name: 'open_non_id_object_array_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            facets: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } },
            events: { type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } },
          },
          required: ['facets', 'events'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'ref_items_sibling_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { $ref: '#/$defs/Event' } },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'allof_items_sibling_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { allOf: [{ type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] }] } },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'untyped_items_sibling_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array', items: {} },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'missing_items_sibling_preserves_multi_array_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: { type: 'array' },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'item_level_enum_container_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  uuid: { type: 'string', minLength: 1 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['uuid', 'event_id'],
                enum: [
                  { uuid: 'u1', event_id: 'e1' },
                  { uuid: 'u1', event_id: 'e2' },
                ],
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'array_level_const_container_fails_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              const: [
                { uuid: 'u1', event_id: 'e1' },
                { uuid: 'u1', event_id: 'e2' },
              ],
              items: {
                type: 'object',
                properties: {
                  uuid: { type: 'string', minLength: 1 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['uuid', 'event_id'],
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'prefix_items_with_items_false_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              prefixItems: [{ type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] }],
              items: false,
            },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'nullable_items_with_array_const_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              items: { type: ['object', 'null'], properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] },
              const: [{ event_id: 'e1' }],
            },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'union_array_narrowed_by_allof_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {
              type: ['array', 'object'],
              allOf: [{ type: 'array', items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] } }],
            },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'typeless_ref_and_empty_siblings_preserve_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: { $ref: '#/$defs/Events' },
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'undeclared_root_required_sibling_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'competing_domain_ids_fail_closed_regardless_of_order',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  order_id: { type: 'string', minLength: 1 },
                  event_id: { type: 'string', minLength: 1 },
                },
                required: ['order_id', 'event_id'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'competing_primary_ids_fail_closed_regardless_of_order',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  guid: { type: 'string', minLength: 1 },
                  uuid: { type: 'string', minLength: 1 },
                },
                required: ['guid', 'uuid'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'competing_domain_ids_reversed_fail_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  event_id: { type: 'string', minLength: 1 },
                  order_id: { type: 'string', minLength: 1 },
                },
                required: ['event_id', 'order_id'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'competing_primary_ids_reversed_fail_closed',
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  uuid: { type: 'string', minLength: 1 },
                  guid: { type: 'string', minLength: 1 },
                },
                required: ['uuid', 'guid'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
      {
        name: 'typeless_empty_object_sibling_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: {},
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'typeless_boolean_true_sibling_preserves_ambiguity',
        outputSchema: {
          type: 'object',
          properties: {
            events: true,
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['events', 'related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'root_array_object_union_fails_closed',
        outputSchema: {
          type: ['array', 'object'],
          items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] },
          properties: {
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'root_object_array_union_fails_closed',
        outputSchema: {
          type: ['object', 'array'],
          items: { type: 'object', properties: { event_id: { type: 'string', minLength: 1 } }, required: ['event_id'] },
          properties: {
            related_orders: { type: 'array', items: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'] } },
          },
          required: ['related_orders'],
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'ambiguous_keyless_strict_arrays_fail_closed',
        outputSchema: {
          type: 'object',
          properties: {
            details: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } } } },
            events: { type: 'array', items: { type: 'object', properties: { serial: { type: 'string', minLength: 1 } }, required: ['serial'] } },
          },
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'invalid_items_path_segment_skipped',
        outputSchema: {
          type: 'object',
          properties: {
            'bad items': { type: 'array', items: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
          },
        },
        expectedItemsPath: undefined,
        expectedDedupeKey: undefined,
      },
      {
        name: 'invalid_dedupe_path_segment_skipped',
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { 'bad segment_id': { type: 'string', minLength: 1 } }, required: ['bad segment_id'] } },
          },
        },
        expectedItemsPath: 'items',
        expectedDedupeKey: undefined,
      },
    ];
    for (const tc of failClosedMatrix) {
      const tool = {
        name: tc.name,
        description: tc.name,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: tc.outputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      };
      const built = buildConnectPollTriggerNode(baseTrigger, tool);
      expect(built.itemsPath, tc.name).toBe(tc.expectedItemsPath);
      expect(built.dedupeKeyPath, tc.name).toBe(tc.expectedDedupeKey);
      if (tc.expectedItemsPath !== undefined && tc.expectedDedupeKey !== undefined) {
        const check = validateStudioFlow(
          {
            schema: 'archway.flows.definition.v1',
            slug: `poll-${tc.name.replaceAll('_', '-')}`,
            title: tc.name,
            tenant: { connectProfileSlug: 'store-primary' },
            trigger: built,
            nodes: [{ id: 'done', type: 'noop' }],
            edges: [{ from: built.id, port: 'out', to: 'done' }],
          },
          [tool],
        );
        expect(check.ok, `${tc.name}: ${JSON.stringify(check.findings)}`).toBe(true);
      }
    }

    const signedZeroInferred = inferPollToolConfig({
      name: 'signed_zero_enum_distinct',
      description: 'Treats 0 and -0 as distinct worker keys',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: { type: 'array', items: { type: 'object', properties: { key: { enum: [0, -0] } }, required: ['key'] } },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    });
    expect(signedZeroInferred.dedupeKeyPath).toBe('key');

    const fractionalMultipleInferred = inferPollToolConfig({
      name: 'fractional_multiple_of_checks',
      description: 'Detects integer singleton with fractional multipleOf and keeps valid float multipleOf range',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer', minimum: 1, maximum: 5, multipleOf: 1.5 },
                uuid: { type: 'number', minimum: 0.2, maximum: 0.3, multipleOf: 0.1 },
                event_id: { type: 'string', minLength: 1 },
              },
              required: ['id', 'uuid', 'event_id'],
            },
          },
        },
        required: ['items'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    });
    expect(fractionalMultipleInferred.dedupeKeyPath).toBe('uuid');

    const unsafeIntBoundInferred = inferPollToolConfig({
      name: 'unsafe_int_bound_terminates',
      description: 'Large unsafe integer bounds with fractional multipleOf terminate cleanly',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer', minimum: 9007199254740992, maximum: 9007199254740996, multipleOf: 1.5 },
              },
              required: ['id'],
            },
          },
        },
        required: ['items'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    });
    expect(unsafeIntBoundInferred.itemsPath).toBe('items');

    const exactDecimalInferred = inferPollToolConfig({
      name: 'exact_decimal_218_63_to_218_64',
      description: 'Exact decimal multipleOf recognizes 218.63 and 218.64 as distinct values',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'number', minimum: 218.63, maximum: 218.64, multipleOf: 0.01 },
                order_id: { type: 'string' },
              },
              required: ['id', 'order_id'],
            },
          },
        },
        required: ['items'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    });
    expect(exactDecimalInferred.dedupeKeyPath).toBe('id');

    expect(
      isPollableConnectTool({
        name: 'sole_nullable_items_tool',
        description: 'Nullable object items are excluded from poll tool picker',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: ['object', 'null'], properties: { id: { type: 'string', minLength: 1 } }, required: ['id'] } },
          },
          required: ['items'],
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      }),
    ).toBe(false);
  });

  it('rejects unknown, mutating, and single-record poll tools in both Studio validation and standalone publish', async () => {
    const refundTool = exportTop25ConnectTools().find(t => t.name === 'stripe_create_refund')!;
    const singleGetTool = exportTop25ConnectTools().find(t => t.name === 'shopify_get_order')!;
    const mutatingPollFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'studio-mutating-poll',
      title: 'Studio Mutating Poll',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_start',
        type: 'poll',
        intervalSec: 300,
        source: {
          kind: 'connect_tool',
          tool: refundTool.name,
          schemaHash: refundTool.schemaHash,
          args: { payment_intent_id: 'pi_1', amount_cents: 500 },
          sideEffects: 'none',
        },
        itemsPath: 'items',
        dedupeKeyPath: 'id',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_start', port: 'out', to: 'done' }],
    };
    const mutatingCheck = validateStudioFlow(mutatingPollFlow);
    expect(mutatingCheck.ok).toBe(false);
    expect(mutatingCheck.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER')).toBe(true);

    const singleRecordPollFlow: StudioFlow = {
      ...mutatingPollFlow,
      slug: 'studio-single-record-poll',
      trigger: {
        ...mutatingPollFlow.trigger,
        source: {
          kind: 'connect_tool',
          tool: singleGetTool.name,
          schemaHash: singleGetTool.schemaHash,
          args: { order_id: 'ord_1' },
          sideEffects: 'none',
        },
        itemsPath: 'orders',
        dedupeKeyPath: 'order_id',
      },
    };
    const singleCheck = validateStudioFlow(singleRecordPollFlow);
    expect(singleCheck.ok).toBe(false);
    expect(singleCheck.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.itemsPath')).toBe(true);

    const unknownPollFlow: StudioFlow = {
      ...mutatingPollFlow,
      slug: 'studio-unknown-poll',
      trigger: {
        ...mutatingPollFlow.trigger,
        source: {
          kind: 'connect_tool',
          tool: 'unknown_untrusted_tool',
          schemaHash: refundTool.schemaHash,
          args: {},
          sideEffects: 'none',
        },
      },
    };
    const unknownCheck = validateStudioFlow(unknownPollFlow);
    expect(unknownCheck.ok).toBe(false);
    expect(unknownCheck.findings.some(f => f.rule === 'UNKNOWN_TOOL')).toBe(true);

    const ds = createStandaloneDataSource();
    await ds.saveDraft(mutatingPollFlow);
    await expect(ds.publishFlow(mutatingPollFlow.slug)).rejects.toThrow(/Cannot publish invalid automation/);
    await ds.saveDraft(singleRecordPollFlow);
    await expect(ds.publishFlow(singleRecordPollFlow.slug)).rejects.toThrow(/Cannot publish invalid automation/);
    await ds.saveDraft(unknownPollFlow);
    await expect(ds.publishFlow(unknownPollFlow.slug)).rejects.toThrow(/Cannot publish invalid automation/);
  });
});
