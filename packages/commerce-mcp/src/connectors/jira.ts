import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type JiraProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const SAFE_JIRA_PROJECT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateProjectKey(raw: unknown): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!SAFE_JIRA_PROJECT_KEY_RE.test(key)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'jira project_key must start with a letter and contain only ASCII letters, digits, or underscores',
      { provider: 'jira' },
    );
  }
  return key;
}

export function createJiraHandlers(cfg: JiraProviderConfig): Record<string, ToolHandler> {
  const authorization = cfg.email
    ? `Basic ${Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString('base64')}`
    : `Bearer ${cfg.apiToken}`;

  const headers = (withBody = false): Record<string, string> => ({
    authorization,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async jira_search_issues(args, ctx) {
      const projectKey = validateProjectKey(args.project_key);
      const nextPageToken =
        typeof args.next_page_token === 'string' && args.next_page_token.trim().length > 0
          ? assertOpaqueCursorInputLength('jira', 'next_page_token', args.next_page_token)
          : undefined;

      const url = new URL(`${cfg.baseUrl}/rest/api/3/search/jql`);
      url.searchParams.set('jql', `project = "${projectKey}" ORDER BY updated DESC`);
      url.searchParams.set('fields', 'summary,status');
      url.searchParams.set('maxResults', '50');
      if (nextPageToken) {
        url.searchParams.set('nextPageToken', nextPageToken);
      }
      assertUrlWithinBase('jira', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'jira',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('jira', response, 'jira_search_issues');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'jira search issues returned non-JSON body', {
          provider: 'jira',
          status: response.status,
        });
      }

      const rawIssues = Array.isArray(response.json.issues) ? response.json.issues : [];
      const issues = rawIssues
        .filter(isObject)
        .map(issue => {
          const key = nonEmptyStr(issue.key);
          const fields = isObject(issue.fields) ? issue.fields : {};
          const summary = nonEmptyStr(fields.summary) ?? nonEmptyStr(issue.summary);
          if (!key || !summary) return null;
          const status = isObject(fields.status)
            ? nonEmptyStr(fields.status.name)
            : nonEmptyStr(fields.status) ?? nonEmptyStr(issue.status);
          return {
            key: key.slice(0, 32),
            summary: summary.slice(0, 256),
            ...(status ? { status: status.slice(0, 64) } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const rawNextToken =
        typeof response.json.nextPageToken === 'string' && response.json.nextPageToken.trim().length > 0
          ? response.json.nextPageToken
          : typeof response.json.next_page_token === 'string' && response.json.next_page_token.trim().length > 0
            ? response.json.next_page_token
            : undefined;
      const returnedNextToken = assertOpaqueCursorLength('jira', 'next_page_token', rawNextToken, response.status);
      return {
        issues,
        ...(returnedNextToken ? { next_page_token: returnedNextToken } : {}),
      };
    },

    async jira_create_issue(args, ctx) {
      const projectKey = validateProjectKey(args.project_key);
      const summary = String(args.summary).trim();
      const issueType = nonEmptyStr(args.issue_type) ?? 'Task';

      const url = new URL(`${cfg.baseUrl}/rest/api/3/issue`);
      assertUrlWithinBase('jira', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'jira',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            fields: {
              project: { key: projectKey },
              summary,
              issuetype: { name: issueType },
            },
          }),
        },
        ctx,
      );
      assertUpstreamOk('jira', response, 'jira_create_issue');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'jira create issue returned non-JSON body', {
          provider: 'jira',
          status: response.status,
        });
      }
      const issueKey = nonEmptyStr(response.json.key);
      const issueId = nonEmptyStr(response.json.id) ?? (typeof response.json.id === 'number' ? String(response.json.id) : undefined);
      if (!issueKey || !issueId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'jira create issue response missing key or id', {
          provider: 'jira',
          status: response.status,
        });
      }
      return {
        issue_key: issueKey.slice(0, 32),
        issue_id: issueId.slice(0, 64),
      };
    },
  };
}
