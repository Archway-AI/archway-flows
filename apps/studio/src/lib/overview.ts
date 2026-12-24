import type { FlowTemplateDescriptor } from '@archwayai/flows-extensions';
import { categoryName } from './app-names';
import type { StudioFlow } from './types';

export type DirectoryTab = 'workflows' | 'templates';

export interface DirectoryEntry {
  flow: StudioFlow;
  status: string;
}

export interface DirectorySummary {
  total: number;
  active: number;
  drafts: number;
  templates: number;
}

export function normalizeDirectoryTab(raw: string | null | undefined): DirectoryTab {
  return raw === 'templates' ? 'templates' : 'workflows';
}

export function summarizeDirectory(entries: readonly DirectoryEntry[], templateCount: number): DirectorySummary {
  return {
    total: entries.length,
    active: entries.filter(entry => entry.status === 'active').length,
    drafts: entries.filter(entry => entry.status === 'draft').length,
    templates: templateCount,
  };
}

export function filterDirectoryEntries(entries: readonly DirectoryEntry[], query: string, status: string): DirectoryEntry[] {
  const search = query.trim().toLowerCase();
  return entries.filter(({ flow, status: entryStatus }) =>
    (!search || `${flow.title} ${flow.slug} ${flow.description ?? ''}`.toLowerCase().includes(search)) &&
    (!status || entryStatus === status),
  );
}

export function filterTemplates(templates: readonly FlowTemplateDescriptor[], category: string, app: string): FlowTemplateDescriptor[] {
  return templates.filter(template => (!category || categoryName(template.category) === category) && (!app || template.apps.includes(app)));
}

export function describeFlowTrigger(flow: StudioFlow): string {
  const trigger = flow.trigger;
  if (typeof trigger.eventName === 'string' && trigger.eventName) return trigger.eventName;
  if (trigger.type === 'webhook' && typeof trigger.provider === 'string' && trigger.provider) return `${trigger.provider} webhook`;
  return trigger.type.replaceAll('_', ' ');
}

export function nextTemplateCopySlug(templateSlug: string, existing: ReadonlySet<string>): string {
  let candidate = `${templateSlug.slice(0, 55)}-copy`;
  let suffix = 2;
  while (existing.has(candidate)) candidate = `${templateSlug.slice(0, 52)}-copy-${suffix++}`;
  return candidate;
}

export const TEMPLATE_COPY_MAX_ATTEMPTS = 5;

export function isSlugConflictError(reason: unknown): boolean {
  return reason instanceof Error && (reason as { status?: number }).status === 409;
}

export async function createTemplateCopy<T>(
  templateSlug: string,
  existingSlugs: Iterable<string>,
  create: (newSlug: string) => Promise<T>,
  maxAttempts = TEMPLATE_COPY_MAX_ATTEMPTS,
): Promise<T> {
  const existing = new Set(existingSlugs);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const newSlug = nextTemplateCopySlug(templateSlug, existing);
    try {
      return await create(newSlug);
    } catch (reason) {
      if (!isSlugConflictError(reason)) throw reason;
      existing.add(newSlug);
    }
  }
  throw new Error(`Unable to allocate a unique slug for a copy of "${templateSlug}".`);
}
