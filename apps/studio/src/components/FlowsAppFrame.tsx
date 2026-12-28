'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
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

const FrameLink = forwardRef<HTMLAnchorElement, ArchwayShellLinkProps>(function FrameLink(
  { href, ...rest },
  ref,
) {
  if (/^https?:\/\//i.test(href) || href.startsWith('/api/')) {
    return <a ref={ref} href={href} {...rest} />;
  }
  return <NextLink ref={ref} href={href} {...rest} />;
});

export interface FlowsPageHeaderOverride {
  readonly title?: string;
  readonly back?: FrameBackLink;
  readonly actions?: FrameActions;
  readonly assistant?: FrameAssistant;
}

interface FlowsFrameContextValue {
  readonly appName: string;
  readonly consoleConfigured: boolean;
  readonly consoleState: FrameConsole | 'unavailable' | 'none';
  readonly signedIn: boolean;
  readonly orgRole?: string;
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

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function defaultPageMeta(pathname: string, appName: string): { title: string; currentId?: string } {
  if (pathname.startsWith('/runs')) return { title: 'Runs', currentId: 'runs' };
  if (pathname.startsWith('/app-steps')) return { title: 'App steps', currentId: 'app-steps' };
  if (pathname.startsWith('/templates')) return { title: 'Templates', currentId: 'flows' };
  if (pathname.startsWith('/settings')) return { title: `${appName} settings`, currentId: 'settings' };
  if (pathname.startsWith('/sign-in')) return { title: 'Sign in', currentId: undefined };
  if (pathname.startsWith('/flows/')) return { title: safeDecodeSegment(pathname.slice('/flows/'.length)), currentId: 'flows' };
  return { title: appName, currentId: 'flows' };
}

export function FlowsAppFrame({
  initialContext,
  children,
}: {
  initialContext: ServerFrameContext;
  children: ReactNode;
}) {
  const pathname = usePathname() || '/';
  const signOutFormRef = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [pageHeader, setPageHeaderState] = useState<FlowsPageHeaderOverride | null>(null);

  useEffect(() => {
    const saved = sessionStorage.getItem('flows-studio-mode');
    if (saved === 'light' || saved === 'dark') {
      setMode(saved);
      document.documentElement.dataset.dsMode = saved;
    }
  }, []);

  const toggleMode = useCallback(() => {
    setMode(current => {
      const next = current === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.dsMode = next;
      sessionStorage.setItem('flows-studio-mode', next);
      return next;
    });
  }, []);

  const setPageHeader = useCallback((override: FlowsPageHeaderOverride | null) => {
    setPageHeaderState(override);
  }, []);

  const { appName, consoleConfigured, consoleState, signedIn } = initialContext;
  const defaults = defaultPageMeta(pathname, appName);

  const nav: FrameNav = useMemo(
    () => ({
      kind: 'menu',
      currentId: defaults.currentId,
      groups: [
        {
          items: [
            { id: 'flows', label: appName, href: '/', icon: 'flow' },
            { id: 'runs', label: 'Runs', href: '/runs', icon: 'clock' },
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
    [appName, defaults.currentId],
  );

  const storeControl: FrameStoreControl | undefined = useMemo(() => {
    if (typeof consoleState !== 'object' || consoleState === null || !initialContext.storeId) {
      return undefined;
    }
    const bound = consoleState.stores.find(store => store.id === initialContext.storeId);
    return bound ? { kind: 'fixed', name: bound.name, host: bound.host } : undefined;
  }, [consoleState, initialContext.storeId]);

  const account: FrameAccount = useMemo(() => {
    const items = [
      {
        label: mode === 'light' ? 'Dark appearance' : 'Light appearance',
        onSelect: toggleMode,
      },
      ...(consoleConfigured && signedIn
        ? [
            {
              label: 'Sign out',
              onSelect: () => {
                signOutFormRef.current?.requestSubmit();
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
      name: initialContext.accountName ?? (consoleConfigured ? 'Not signed in' : 'Standalone'),
      items,
    };
  }, [consoleConfigured, initialContext.accountName, mode, pathname, signedIn, toggleMode]);

  const contextValue: FlowsFrameContextValue = useMemo(
    () => ({
      appName,
      consoleConfigured,
      consoleState,
      signedIn,
      orgRole: initialContext.orgRole,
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
      initialContext.replayScope,
      mode,
      setPageHeader,
      signedIn,
    ],
  );

  return (
    <FlowsFrameContext.Provider value={contextValue}>
      <AppFrame
        appSlug="flows"
        appName={appName}
        console={consoleState}
        nav={nav}
        title={pageHeader?.title ?? defaults.title}
        back={pageHeader?.back}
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
