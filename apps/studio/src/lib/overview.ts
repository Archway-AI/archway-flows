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
