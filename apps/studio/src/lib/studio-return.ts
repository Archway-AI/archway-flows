import { isStartFilter } from './automations';
import { isTemplatePurpose } from './template-purpose';

export type StudioSearchParams = Record<string, string | string[] | undefined>;

export function isStudioSelection(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

// Free text, fragments and framework parameters stay off the sign-in page.
export function studioReturnPath(path: string, params: StudioSearchParams): string {
  let keys: string[] = [];
  if (path === '/runs') keys = ['flow', 'run', 'status'];
  else if (path.startsWith('/flows/')) keys = ['tab', 'mode', 'run', 'node'];
  else if (path === '/templates' || path === '/app-steps') keys = ['app'];
  else if (path === '/') keys = ['status'];

  const search = new URLSearchParams();
  for (const key of keys) {
    const value = params[key];
    if (isStudioSelection(value)) search.set(key, value);
  }
  if (path === '/') {
    if (typeof params.start === 'string' && isStartFilter(params.start)) search.set('start', params.start);
    if (params.new === '1') search.set('new', '1');
  }
  if (path === '/templates' && typeof params.purpose === 'string' && isTemplatePurpose(params.purpose)) {
    search.set('purpose', params.purpose);
  }
  if (path === '/app-steps' && typeof params.kind === 'string' && ['event', 'lookup', 'action'].includes(params.kind)) {
    search.set('kind', params.kind);
  }
  return search.size ? path + '?' + search : path;
}

export function studioRetryPath(page: URL): string {
  const path = page.pathname;
  const studioPage = ['/', '/runs', '/app-steps', '/templates', '/settings', '/settings/services'].includes(path);
  if (!studioPage && !/^\/flows\/[A-Za-z0-9._-]+$/.test(path)) return '/';

  const params = Object.fromEntries(page.searchParams);
  for (const key of page.searchParams.keys()) {
    if (page.searchParams.getAll(key).length !== 1) delete params[key];
  }
  const destination = new URL(studioReturnPath(path, params), page.origin);
  for (const key of ['org_id', 'store_id', 'flows_reauth']) {
    const value = params[key];
    if (isStudioSelection(value)) destination.searchParams.set(key, value);
  }
  return destination.pathname + destination.search;
}
