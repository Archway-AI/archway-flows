import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type LinearProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createLinearHandlers(cfg: LinearProviderConfig): Record<string, ToolHandler> {
  const runGraphql = async (
    query: string,
    variables: Record<string, unknown>,
    ctx: Parameters<ToolHandler>[1],
    action: string,
    safeToRetry: boolean,
  ): Promise<Record<string, unknown>> => {
    const response = await boundedHttpFetch(
      'linear',
      cfg.baseUrl,
      {
        method: 'POST',
        headers: {
          authorization: cfg.authorizationHeader,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ query, variables }),
        retry: { safeToRetry },
      },
      ctx,
    );
    assertUpstreamOk('linear', response, action);
    if (!isObject(response.json)) {
      throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `linear ${action} returned non-JSON body`, {
        provider: 'linear',
        status: response.status,
      });
    }
    if (Array.isArray(response.json.errors) && response.json.errors.length > 0) {
      const first = response.json.errors[0];
      const message = isObject(first) && typeof first.message === 'string' ? first.message : 'Linear GraphQL error';
      throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `linear ${action}: ${message}`, {
        provider: 'linear',
      });
    }
    return isObject(response.json.data) ? response.json.data : {};
  };

  return {
    async linear_create_issue(args, ctx) {
      const input: Record<string, unknown> = {
        teamId: String(args.team_id).trim(),
        title: String(args.title).trim(),
      };
      if (typeof args.description === 'string' && args.description.length > 0) {
        input.description = args.description;
      }
      if (typeof args.priority === 'number' && Number.isInteger(args.priority) && args.priority >= 0) {
        input.priority = Math.min(args.priority, 4);
      }

      const data = await runGraphql(
        `mutation IssueCreate($input: IssueCreateInput!) {
          issueCreate(input: $input) {
            success
            issue { id identifier url }
          }
        }`,
        { input },
        ctx,
        'linear_create_issue',
        false,
      );

      const created = isObject(data.issueCreate) ? data.issueCreate : undefined;
      if (!created || created.success === false || !isObject(created.issue)) {
        throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', 'linear issueCreate failed to return created issue', {
          provider: 'linear',
        });
      }
      const issue = created.issue;
      const issueId = nonEmptyStr(issue.id);
      const identifier = nonEmptyStr(issue.identifier);
      if (!issueId || !identifier) {
        throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', 'linear issueCreate missing id or identifier', {
          provider: 'linear',
        });
      }
      const url = nonEmptyStr(issue.url);
      return {
        issue_id: issueId.slice(0, 64),
        identifier: identifier.slice(0, 32),
        ...(url ? { url: url.slice(0, 512) } : {}),
      };
    },

    async linear_list_triage_issues(args, ctx) {
      const teamId = String(args.team_id).trim();
      const after = typeof args.after === 'string' && args.after.trim().length > 0
        ? assertOpaqueCursorInputLength('linear', 'after', args.after)
        : undefined;
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 25;

      const data = await runGraphql(
        `query ListTriageIssues($teamId: ID!, $first: Int!, $after: String) {
          issues(
            first: $first
            after: $after
            filter: { team: { id: { eq: $teamId } }, state: { type: { eq: "triage" } } }
          ) {
            nodes { id identifier title }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { teamId, first: limit, ...(after ? { after } : {}) },
        ctx,
        'linear_list_triage_issues',
        true,
      );

      const conn = isObject(data.issues) ? data.issues : {};
      const nodes = Array.isArray(conn.nodes) ? conn.nodes : [];
      const issues = nodes
        .filter(isObject)
        .map(node => {
          const issueId = nonEmptyStr(node.id);
          const identifier = nonEmptyStr(node.identifier);
          const title = nonEmptyStr(node.title);
          if (!issueId || !identifier || !title) return null;
          return {
            issue_id: issueId.slice(0, 64),
            identifier: identifier.slice(0, 32),
            title: title.slice(0, 200),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
      const rawNextCursor =
        pageInfo.hasNextPage === true && typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.trim().length > 0
          ? pageInfo.endCursor
          : undefined;
      const nextCursor = assertOpaqueCursorLength('linear', 'next_cursor', rawNextCursor);
      return {
        issues,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },
  };
}
