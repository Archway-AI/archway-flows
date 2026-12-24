const PUBLIC_PREFIXES: readonly string[] = ['/forms/', '/chat/'];

export function isPublicHostedPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some(prefix => pathname.startsWith(prefix) && pathname.length > prefix.length);
}
