import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type GitHubProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseRepoOwnerAndName(rawRepo: unknown): { readonly owner: string; readonly name: string } {
  if (typeof rawRepo !== 'string') {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'github repo must be formatted as "owner/repo"', {
      provider: 'github',
    });
  }
  const trimmed = rawRepo.trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'github repo must be formatted as "owner/repo"', {
      provider: 'github',
    });
  }
  const owner = encodeSafePathSegment('github', 'repo_owner', parts[0]);
  const name = encodeSafePathSegment('github', 'repo_name', parts[1]);
  return { owner, name };
}

function extractNextPageCursor(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    if (!/rel\s*=\s*"next"/i.test(part)) continue;
    const match = /<([^>]+)>/.exec(part);
    if (!match) continue;
    try {
      const nextUrl = new URL(match[1]!);
      const page = nextUrl.searchParams.get('page');
      if (page && /^\d+$/.test(page)) return page;
    } catch {
      // Ignore malformed link header segment
    }
  }
  return undefined;
}

export function createGitHubHandlers(cfg: GitHubProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'archway-commerce-mcp',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async github_create_issue(args, ctx) {
      const { owner, name } = parseRepoOwnerAndName(args.repo);
      const title = String(args.title).trim();
      const body = typeof args.body === 'string' ? args.body : undefined;

      const url = new URL(`${cfg.baseUrl}/repos/${owner}/${name}/issues`);
      assertUrlWithinBase('github', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'github',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            title,
            ...(body !== undefined ? { body } : {}),
          }),
        },
        ctx,
      );
      assertUpstreamOk('github', response, 'github_create_issue');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'github create issue returned non-JSON body', {
          provider: 'github',
          status: response.status,
        });
      }
      const issueNumber = typeof response.json.number === 'number' && Number.isSafeInteger(response.json.number) && response.json.number >= 1
        ? response.json.number
        : undefined;
      const issueUrl = nonEmptyStr(response.json.html_url) ?? nonEmptyStr(response.json.url);
      if (issueNumber === undefined || !issueUrl) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'github create issue response missing number or url', {
          provider: 'github',
          status: response.status,
        });
      }
      return {
        issue_number: issueNumber,
        url: issueUrl.slice(0, 512),
      };
    },

    async github_list_pull_requests(args, ctx) {
      const { owner, name } = parseRepoOwnerAndName(args.repo);
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 30;
      let page = 1;
      if (typeof args.cursor === 'string' && args.cursor.trim()) {
        const rawCursor = args.cursor.trim();
        if (!/^\d+$/.test(rawCursor) || Number(rawCursor) < 1) {
          throw new CommerceMcpError('INVALID_ARGUMENTS', 'github cursor must be a positive page number', {
            provider: 'github',
          });
        }
        page = Number(rawCursor);
      }

      const url = new URL(`${cfg.baseUrl}/repos/${owner}/${name}/pulls`);
      url.searchParams.set('state', 'open');
      url.searchParams.set('per_page', String(limit));
      url.searchParams.set('page', String(page));
      assertUrlWithinBase('github', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'github',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('github', response, 'github_list_pull_requests');
      if (!Array.isArray(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'github list pull requests returned non-array body', {
          provider: 'github',
          status: response.status,
        });
      }

      const pullRequests = response.json
        .filter(isObject)
        .map(pr => {
          const number = typeof pr.number === 'number' && Number.isSafeInteger(pr.number) && pr.number >= 1
            ? pr.number
            : undefined;
          const title = nonEmptyStr(pr.title);
          if (number === undefined || !title) return null;
          const author = isObject(pr.user) ? nonEmptyStr(pr.user.login) : nonEmptyStr(pr.author);
          return {
            number,
            title: title.slice(0, 200),
            ...(author ? { author: author.slice(0, 64) } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const nextCursor = assertOpaqueCursorLength(
        'github',
        'next_cursor',
        extractNextPageCursor(response.headers.get('link')),
        response.status,
      );
      return {
        pull_requests: pullRequests,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },
  };
}
