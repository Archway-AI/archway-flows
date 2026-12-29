'use client';

import NextLink from 'next/link';
import { runState } from '../lib/run-words';
import { studioSearch, searchLists } from './studio-search';
import { getStudioDataSource } from '../lib/studio-data-source';
import { usePathname, useRouter } from 'next/navigation';
import {
  AppFrame,
  type FrameAccount,
  type FrameActions,
  type FrameAssistant,
  type FrameBackLink,
  type FrameConsole,
  type FrameNav,
  type FrameStoreControl,
} from '@archwayai/ui/frame';
import type { ArchwayShellLinkProps } from '@archwayai/ui/shell';
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ServerFrameContext } from '../lib/server-frame';

const RUNS_LABEL = 'Failed or waiting for approval, in the newest 50';

const FrameLink = forwardRef<HTMLAnchorElement, ArchwayShellLinkProps>(function FrameLink(
  { href, ...rest },
  ref,
) {
  if (/^https?:\/\//i.test(href) || href.startsWith('/api/')) {
    return <a ref={ref} href={href} {...rest} />;
  }
  const description = href === '/runs' ? RUNS_LABEL : undefined;
  return <NextLink ref={ref} href={href} {...rest} title={description ?? rest.title} aria-description={description ?? rest['aria-description']} />;
});

export interface FlowsPageHeaderOverride {
  readonly title?: string;
  readonly automation?: { label: string; href: string };
  readonly titleBadge?: React.ReactNode;
  readonly back?: FrameBackLink;
  readonly actions?: FrameActions;
  readonly requestLeave?: (proceed: () => void) => void;
  readonly assistant?: FrameAssistant;
  readonly showShortcuts?: () => void;
  readonly askAssistant?: (query: string) => void;
}

interface FlowsFrameContextValue {
  readonly appName: string;
  readonly consoleConfigured: boolean;
  readonly consoleState: FrameConsole | 'unavailable' | 'none';
  readonly signedIn: boolean;
  readonly orgRole?: string;
  readonly organizationName?: string;
  readonly replayScope?: string;
  readonly consoleUrl?: string;
  readonly mode: 'light' | 'dark';
  readonly setPageHeader: (override: FlowsPageHeaderOverride | null) => void;
}

const FlowsFrameContext = createContext<FlowsFrameContextValue | null>(null);

export function useFlowsFrame(): FlowsFrameContextValue | null {
  return useContext(FlowsFrameContext);
}

export function useFlowsPageHeader(override: FlowsPageHeaderOverride | null) {
  const ctx = useFlowsFrame();
  const setPageHeader = ctx?.setPageHeader;
  useEffect(() => {
    if (!setPageHeader) return;
    setPageHeader(override);
    return () => setPageHeader(null);
  }, [setPageHeader, override]);
}

function defaultPageMeta(pathname: string, appName: string): { title: string; currentId?: string } {
  if (pathname.startsWith('/runs')) return { title: 'Runs', currentId: 'runs' };
  if (pathname.startsWith('/app-steps')) return { title: 'App steps', currentId: 'app-steps' };
  if (pathname.startsWith('/templates')) return { title: 'Templates', currentId: 'templates' };
  if (pathname.startsWith('/settings')) return pathname.endsWith('/services') ? { title: 'Services', currentId: 'services' } : { title: 'General', currentId: 'general' };
  if (pathname.startsWith('/sign-in')) return { title: 'Sign in', currentId: undefined };
  if (pathname.startsWith('/flows/')) return { title: 'Automation', currentId: 'flows' };
  return { title: appName, currentId: 'flows' };
}

export function FlowsAppFrame({
  apiEnabled = false,
  initialContext,
  children,
}: {
  apiEnabled?: boolean;
  initialContext: ServerFrameContext;
  children: ReactNode;
}) {
  const pathname = usePathname() || '/';
  const signOutFormRef = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [pageHeader, setPageHeaderState] = useState<FlowsPageHeaderOverride | null>(null);

  const [theme, setTheme] = useState<'light' | 'dark' | 'auto'>('light');
  useEffect(() => {
    const saved = sessionStorage.getItem('flows-studio-mode');
    if (saved === 'light' || saved === 'dark' || saved === 'auto') setTheme(saved);
  }, []);

  useEffect(() => {
    const system = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => {
      const value = theme === 'auto' ? (system?.matches ? 'dark' : 'light') : theme;
      setMode(value);
      document.documentElement.dataset.dsMode = value;
    };
    apply();
    if (theme !== 'auto') return;
    system?.addEventListener?.('change', apply);
    return () => system?.removeEventListener?.('change', apply);
  }, [theme]);

  const setPageHeader = useCallback((override: FlowsPageHeaderOverride | null) => {
    setPageHeaderState(override);
  }, []);

  const { appName, consoleConfigured, consoleState, signedIn } = initialContext;
  const defaults = defaultPageMeta(pathname, appName);

  const lists = useMemo(() => searchLists(getStudioDataSource(apiEnabled)), [apiEnabled]);
  const [attention, setAttention] = useState<number | null>();
  useEffect(() => {
    if (consoleConfigured && !signedIn) return;
    let active = true;
    setAttention(undefined);
    lists.runs().then(rows => {
      if (active) setAttention(rows.slice(0, 50).filter(row => !row.dryRun &&
        ['failed', 'waiting_approval'].includes(runState(row).filter)).length);
    }).catch(() => { if (active) setAttention(null); });
    return () => { active = false; };
  }, [lists, pathname, consoleConfigured, signedIn]);
  const nav: FrameNav = useMemo(
    () => pathname.startsWith('/settings') ? {
      kind: 'menu',
      back: { label: appName, href: '/' },
      currentId: defaults.currentId,
      groups: [{ items: [
        { id: 'general', label: 'General', href: '/settings', icon: 'gear' },
        { id: 'services', label: 'Services', href: '/settings/services', icon: 'chain' },
      ] }],
    } : ({
      kind: 'menu',
      currentId: pageHeader?.back?.href === '/runs' ? 'runs' : defaults.currentId,
      groups: [
        {
          items: [
            { id: 'flows', label: appName, href: '/', icon: 'flow' },
            { id: 'runs', label: 'Runs', href: '/runs', icon: 'clock', count: attention ?? undefined, countLoading: attention === undefined },
          ],
        },
        {
          label: 'Build',
          items: [
            { id: 'templates', label: 'Templates', href: '/templates', icon: 'grid' },
            { id: 'app-steps', label: 'App steps', href: '/app-steps', icon: 'grid' },
          ],
        },
      ],
      settings: {
        id: 'settings',
        label: `${appName} settings`,
        href: '/settings',
        icon: 'gear',
      },
    }),
    [appName, defaults.currentId, pathname, attention, pageHeader?.back?.href],
  );

  const storeControl: FrameStoreControl | undefined = useMemo(() => {
    if (typeof consoleState !== 'object' || consoleState === null || !initialContext.storeId) {
      return undefined;
    }
    const bound = consoleState.stores.find(store => store.id === initialContext.storeId);
    return bound ? { kind: 'fixed', name: bound.name, host: bound.host } : undefined;
  }, [consoleState, initialContext.storeId]);

  const router = useRouter();
  const requestLeave = pageHeader?.requestLeave;
  const [recent, setRecent] = useState<{ label: string; href: string }[]>([]);
  const automation = pageHeader?.automation;
  useEffect(() => {
    if (!automation) return;
    setRecent(previous => previous[0]?.href === automation.href && previous[0].label === automation.label
      ? previous : [automation, ...previous.filter(item => item.href !== automation.href)].slice(0, 3));
  }, [automation]);
  const search = useMemo(() => ({
    label: `Search ${appName}`,
    showScope: true,
    onAsk: pageHeader?.askAssistant,
    onSearchApp: studioSearch(getStudioDataSource(apiEnabled),
      !consoleConfigured || ['owner', 'admin', 'editor'].includes(initialContext.orgRole ?? ''),
      url => requestLeave ? requestLeave(() => router.push(url)) : router.push(url), lists, recent),
  }), [apiEnabled, appName, consoleConfigured, initialContext.orgRole, requestLeave, router, lists, recent, pageHeader?.askAssistant]);

  const account: FrameAccount = useMemo(() => {
    const items = [
      ...(pageHeader?.showShortcuts ? [{ label: 'Keyboard shortcuts', icon: 'grid' as const, shortcut: '?', onSelect: pageHeader.showShortcuts }] : []),
      ...(consoleConfigured && signedIn
        ? [
            {
              label: 'Sign out',
              icon: 'arrow' as const,
              onSelect: () => {
                const submit = () => signOutFormRef.current?.requestSubmit();
                if (requestLeave) requestLeave(submit);
                else submit();
              },
            },
          ]
        : consoleConfigured
          ? [
              {
                label: 'Sign in with Archway Console',
                href: `/api/auth/sign-in?returnTo=${encodeURIComponent(pathname)}`,
              },
            ]
          : []),
    ];
    return {
      email: initialContext.accountEmail,
      theme: {
        value: theme,
        onChange: value => {
          sessionStorage.setItem('flows-studio-mode', value);
          setTheme(value);
        },
      },
      name: initialContext.accountName ?? (consoleConfigured ? 'Not signed in' : 'Standalone'),
      items,
    };
  }, [consoleConfigured, initialContext.accountName, initialContext.accountEmail, theme, pathname, signedIn, pageHeader?.showShortcuts, requestLeave]);

  const contextValue: FlowsFrameContextValue = useMemo(
    () => ({
      appName,
      consoleConfigured,
      consoleState,
      signedIn,
      orgRole: initialContext.orgRole,
      organizationName: initialContext.organizationName,
      replayScope: initialContext.replayScope,
      consoleUrl: initialContext.consoleUrl,
      mode,
      setPageHeader,
    }),
    [
      appName,
      consoleConfigured,
      consoleState,
      initialContext.consoleUrl,
      initialContext.orgRole,
      initialContext.organizationName,
      initialContext.replayScope,
      mode,
      setPageHeader,
      signedIn,
    ],
  );

  if (pathname === '/sign-in' || (consoleConfigured && !signedIn)) return children;
  return (
    <FlowsFrameContext.Provider value={contextValue}>
      <AppFrame
        appSlug="flows"
        appName={appName}
        console={consoleState}
        organizationName={consoleConfigured ? undefined : initialContext.organizationName ?? 'Standalone'}
        search={search}
        nav={nav}
        title={pageHeader?.title ?? defaults.title}
        back={pageHeader?.back}
        titleBadge={pageHeader?.titleBadge}
        store={storeControl}
        actions={pageHeader?.actions}
        assistant={pageHeader?.assistant}
        account={account}
        LinkComponent={FrameLink}
      >
        <div className="studio-frame-body">{children}</div>
      </AppFrame>
      {consoleConfigured && signedIn && (
        <form
          ref={signOutFormRef}
          method="post"
          action="/api/auth/sign-out"
          className="studio-sr-only"
          aria-hidden="true"
        />
      )}
    </FlowsFrameContext.Provider>
  );
}
