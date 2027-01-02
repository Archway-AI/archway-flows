import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRunProvenanceBundle } from '../../../../../packages/extensions/src/provenance-bundle';
import { CodeNodeEditor, CodePreviewOutput } from '../../components/CodeNodeEditor';
import { CantTellPrompt } from '../../components/HiddenValueParts';
import { buildConnectionsHref, CredentialMappingChecklist, ImportGraphPreviewSvg, LiquidTranslationTable } from '../../components/ImportFlowModal';
import { JsonTreeDiff } from '../../components/JsonTreeDiff';
import {
  countPastRuns,
  describePastRuns,
  describeWhereTheWayParts,
  NOTHING_IS_SENT,
  PastRunsComparisonView,
  runsGoingAnotherWay,
  stepTitlesFromFlow,
} from '../../components/PastRunsComparisonPanel';
import { ProvenanceDrawerView } from '../../components/ProvenanceDrawer';
import { TriggerTesterModal } from '../../components/TriggerTesterModal';
import {
  buildInputSuggestions,
  buildPreviewInput,
  buildPreviewWorkerSource,
  buildSandboxBootstrap,
  buildSandboxSrcdoc,
  createSandboxPreviewRunner,
  executeCodePreview,
  filterInputSuggestions,
  HIGHLIGHT_MAX_CHARS,
  insertAtSelection,
  lockDownWorkerScope,
  prepareCodeForExecution,
  runCodePreview,
  tokenizeCode,
  DEFAULT_CODE_PREVIEW_LIMITS,
  SANDBOX_CSP,
  SANDBOX_GRACE_MS,
  SANDBOX_HANDSHAKE,
  type CodePreviewExecution,
  type CodePreviewRequest,
  type CodePreviewResult,
  type CodePreviewRunner,
  type SandboxEnvironment,
  type SandboxFrame,
  type SandboxPort,
} from '../code-editor-utils';
import { evaluateFilter } from '@archwayai/flows-config';
import {
  applyHiddenOverrides,
  decideTestStep,
  evaluateTestCondition,
  formatTestValue,
  friendlyFieldName,
  maskHiddenValues,
  NO_HIDDEN_OVERRIDES,
  REDACTED_VALUE,
  withHiddenOverride,
  withoutHiddenOverride,
} from '../hidden-test-values';
import {
  applyCredentialMappingDrafts,
  applyImportAccounts,
  buildImportGraphPreview,
  chooseImportAccount,
  createCredentialMappingDrafts,
  findStepsNeedingAccount,
  fittingAccounts,
  groupImportAccountNeeds,
  previewStudioImport,
  resolveCredentialMappingRows,
  resolveImportAccounts,
  seedImportAccountDrafts,
  serviceLabelFor,
} from '../import-flow';
import { diffJsonTree, filterDiffTree } from '../json-tree-diff';
import { formatLocalDateTime } from '../local-time';
import {
  applyRecentEventToDrafts,
  buildWebhookTriggerPayload,
  describeRecentEvent,
  formatRecentEventTimestamp,
  friendlyEventName,
  summarizeRecentEvent,
} from '../trigger-tester';
import type { StudioFlow, StudioNode } from '../types';
import {
  buildVerifyBundleCommand,
  createWave5cClient,
  normalizeConnectedAccounts,
  normalizeProvenanceBundle,
  normalizeRecentEvents,
  normalizeShadowReplayResponse,
  provenanceBundleFileName,
  Wave5cApiError,
  type ConnectedAccount,
  type RecentTriggerEvent,
  type ShadowReplayReport,
} from '../wave5c-api';
import type { N8nCredentialMapping } from '@archwayai/flows-config';
import type { ReactElement, ReactNode } from 'react';

const NEW_YORK = { timeZone: 'America/New_York', locale: 'en-US' } as const;
const BANNED_WORDS = [/shadow/i, /baseline/i, /candidate/i, /diverged/i, /inconclusive/i, /Original Liquid/, /Flows \$expr/, /\bUTC\b/];

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

function expectPlainWords(html: string) {
  const text = visibleText(html);
  for (const word of BANNED_WORDS) expect(text, String(word)).not.toMatch(word);
}

function findElements(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(child => findElements(child as ReactNode, match));
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [...(match(element) ? [element] : []), ...findElements(element.props.children as ReactNode, match)];
}

const noop = () => undefined;
const inlineRunner: CodePreviewRunner = async request => executeCodePreview(request);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function returnedValue(result: CodePreviewResult): unknown {
  if (result.stage !== 'run') throw new Error(`Expected a run but got ${result.stage}: ${result.error}`);
  expect(result.ok, result.error).toBe(true);
  return JSON.parse(result.returnJson!);
}

const okExecution: CodePreviewExecution = { ok: true, logs: [], returned: true, returnJson: '5', durationMs: 1, truncated: false };

interface FakeFrame extends SandboxFrame {
  attributes: Record<string, string>;
  removed: boolean;
  handshakes: Array<{ message: unknown; targetOrigin: string; transfer: unknown[] }>;
  load(): void;
}

interface FakePort extends SandboxPort {
  closed: boolean;
}

function createFakeSandbox(options: { channel?: boolean } = {}) {
  const frames: FakeFrame[] = [];
  const ports: FakePort[] = [];
  const environment: SandboxEnvironment = {
    createFrame: () => {
      const listeners: Array<() => void> = [];
      const handshakes: FakeFrame['handshakes'] = [];
      const frame: FakeFrame = {
        attributes: {},
        srcdoc: '',
        removed: false,
        handshakes,
        contentWindow: { postMessage: (message, targetOrigin, transfer) => handshakes.push({ message, targetOrigin, transfer }) },
        setAttribute(name, value) {
          frame.attributes[name] = value;
        },
        remove() {
          frame.removed = true;
        },
        addEventListener(_type, listener) {
          listeners.push(listener);
        },
        load() {
          listeners.splice(0).forEach(listener => listener());
        },
      };
      frames.push(frame);
      return frame;
    },
    attach: noop,
    createChannel: () => {
      if (options.channel === false) return null;
      const port: FakePort = {
        onmessage: null,
        closed: false,
        postMessage: noop,
        close() {
          port.closed = true;
        },
      };
      ports.push(port);
      return { port1: port, port2: { transferable: ports.length } };
    },
  };
  return {
    environment,
    frames,
    ports,
    reply: (index: number, data: unknown) => ports[index]!.onmessage?.({ data }),
  };
}

const request = (code: string, input: unknown = {}): CodePreviewRequest => ({ code, input, limits: DEFAULT_CODE_PREVIEW_LIMITS });

describe('Wave 5C code editor tokenizer', () => {
  it('tokenizes losslessly into colored kinds', () => {
    const source = "const total = input.qty * 2; // note\nreturn 'ok' + `t${total}`;";
    const tokens = tokenizeCode(source);
    expect(tokens.map(token => token.text).join('')).toBe(source);
    const kinds = new Set(tokens.map(token => token.kind));
    for (const kind of ['keyword', 'builtin', 'number', 'string', 'comment', 'identifier', 'punctuation']) expect(kinds.has(kind as never)).toBe(true);
    expect(tokenizeCode("'open").find(token => token.kind === 'string')?.unterminated).toBe(true);
  });

  it('treats regex literals as one token and keeps division as punctuation', () => {
    const source = "const a = /'/.test(x); const b = /[(]/g; const c = x / 2 / 3; const d = /@/;";
    const tokens = tokenizeCode(source);
    expect(tokens.map(token => token.text).join('')).toBe(source);
    expect(tokens.filter(token => token.kind === 'regex').map(token => token.text)).toEqual(["/'/", '/[(]/g', '/@/']);
    expect(tokens.some(token => token.kind === 'string')).toBe(false);
  });

  it('keeps nested template expressions in a single string token', () => {
    const source = "const t = `a ${ '}' + `n${1}` } b`; const u = 1;";
    const strings = tokenizeCode(source).filter(token => token.kind === 'string');
    expect(strings.map(token => token.text)).toEqual(["`a ${ '}' + `n${1}` } b`"]);
  });

  it('tokenizes a source at the size limit in linear time', () => {
    const source = 'const value = input.items.map(item => item.id + 1);\n'.repeat(1200).slice(0, DEFAULT_CODE_PREVIEW_LIMITS.maxSourceChars);
    const started = Date.now();
    expect(tokenizeCode(source).length).toBeGreaterThan(1000);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('Wave 5C code preview compile parity with flows-js-runner', () => {
  const run = (source: string, input: unknown = {}, language: 'javascript' | 'typescript' = 'javascript') =>
    runCodePreview(source, language, input, { runner: inlineRunner });

  it('supports export default function, export default arrow, bare run(input), and top-level return', async () => {
    expect(returnedValue(await run('export default function run(input) { return input.n + 1; }', { n: 1 }))).toBe(2);
    expect(returnedValue(await run('export default (input) => ({ doubled: input.n * 2 });', { n: 4 }))).toEqual({ doubled: 8 });
    expect(returnedValue(await run('export default function (input) { return input.n + 5; }', { n: 1 }))).toBe(6);
    expect(returnedValue(await run('function run(input) { return input.n + 10; }', { n: 1 }))).toBe(11);
    expect(returnedValue(await run('const run = input => input.n * 3;', { n: 2 }))).toBe(6);
    expect(returnedValue(await run('const x = input.n;\nreturn x + 100;', { n: 1 }))).toBe(101);
    expect(returnedValue(await run('return run(input);\nfunction run(input) { return 7; }'))).toBe(7);
  });

  it('wraps non-module sources exactly like the production compiler', async () => {
    const prepared = await prepareCodeForExecution('const x = 1;\nreturn x;', 'javascript');
    expect(prepared.ok && prepared.body).toBe('const x = 1;\nreturn x;\n; if (typeof run === "function") { return run(input); }');
  });

  it('rejects imports, named exports, class defaults, and non-function defaults like production', async () => {
    const imported = await run('import fs from "fs";\nreturn 1;');
    expect(imported.stage).toBe('compile');
    expect(imported.stage === 'compile' && imported.error).toMatch(/not allowed/);
    expect((await run('const m = await import("x");\nreturn 1;')).stage).toBe('compile');
    expect((await run('export const a = 1;\nexport default function run() { return 1; }')).stage).toBe('compile');
    expect((await run('export default class A {}')).stage).toBe('compile');
    const notFunction = await run('export default 5;');
    expect(notFunction.stage === 'run' && notFunction.ok).toBe(false);
    expect(notFunction.stage === 'run' && notFunction.error).toMatch(/default export must be a function/);
    expect((await run('export default function run() {}\nexport default function other() {}')).stage).toBe('compile');
  });

  it('rejects TypeScript-only imports and exports before type stripping like compiler.rs', async () => {
    for (const source of [
      'export interface Foo { a: number }\nexport default (input: Foo) => input.a;',
      "import type { X } from 'y';\nexport default (input: X) => 1;",
      'export type Row = { id: string };\nexport default () => 1;',
      "import x = require('y');\nexport default () => 1;",
    ]) {
      const result = await run(source, {}, 'typescript');
      expect(result.stage, source).toBe('compile');
      expect(result.stage === 'compile' && result.error, source).toMatch(/not allowed/);
    }
  });

  it('accepts names, keys, and template literals that production accepts', async () => {
    expect(returnedValue(await run('export default () => { const parent = 1; const location = "US"; return { parent, location }; }'))).toEqual({
      parent: 1,
      location: 'US',
    });
    expect(returnedValue(await run('const parent = 2;\nconst location = "CA";\nexport default () => [parent, location];'))).toEqual([2, 'CA']);
    expect(returnedValue(await run('export default () => ({ import: 1, export: 2 })'))).toEqual({ import: 1, export: 2 });
    expect(returnedValue(await run('const keys = { import: 1 };\nexport default () => keys.import + ({ export: 2 }).export;'))).toBe(3);
    expect(returnedValue(await run('const api = { import() { return 5; } };\nexport default () => api.import();'))).toBe(5);
    expect(returnedValue(await run("export default (input) => `${input.s.replace(/'/g, \"\")}`;", { s: "it's" }))).toBe('its');
    expect(returnedValue(await run('export default (input) => `a${input.s.replace(/"/g, "")}b${`c${/}/.test("}") ? 1 : 0}`}`;', { s: '"x"' }))).toBe('axbc1');
    expect(tokenizeCode("`${s.replace(/'/g, \"\")}`").map(token => token.kind)).toEqual(['string']);
    expect(tokenizeCode("`${s.replace(/'/g, \"\")}`")[0]!.unterminated).toBeUndefined();
    expect(returnedValue(await run('export default () => ({ import: 1, export: 2 })', {}, 'typescript'))).toEqual({ import: 1, export: 2 });
  });

  it('reports async results and warns when console is used', async () => {
    const asyncRun = await run('export default async function run(input) { return 1; }');
    expect(asyncRun.stage === 'run' && asyncRun.error).toMatch(/Async/);
    const logged = await run('console.log("hi", input.name);\nreturn 1;', { name: 'Ada' });
    expect(logged.stage === 'run' && logged.warnings.join(' ')).toMatch(/production runner does not provide it/);
    expect(logged.stage === 'run' && logged.logs).toEqual([{ level: 'log', text: 'hi Ada' }]);
    const quiet = await run('return 1;');
    expect(quiet.stage === 'run' && quiet.warnings).toEqual([]);
  });

  it('labels captured console output as preview-only', () => {
    const html = renderToStaticMarkup(
      <CodePreviewOutput
        result={{
          stage: 'run',
          warnings: [],
          ok: true,
          logs: [{ level: 'log', text: 'hello' }],
          returned: false,
          durationMs: 1,
          truncated: false,
        }}
      />,
    );
    expect(html).toContain('Preview log (not available in production runner)');
  });

  it('caps logs and output, serializes returns, and keeps the caller input untouched', async () => {
    const capped = await runCodePreview('for (let i = 0; i < 500; i += 1) console.log(i);\nreturn "x".repeat(100);', 'javascript', {}, {
      runner: inlineRunner,
      limits: { maxLogEntries: 5, maxOutputChars: 20 },
    });
    expect(capped.stage === 'run' && capped.logs.length).toBe(5);
    expect(capped.stage === 'run' && capped.truncated).toBe(true);
    expect(capped.stage === 'run' && capped.returnJson?.length).toBe(20);
    const input = { a: 1 };
    executeCodePreview(request('input.a = 99; return 1;', input));
    expect(input.a).toBe(1);
    expect((await run('return (;')).stage === 'run').toBe(true);
    expect((await run('throw new Error("boom");')).stage === 'run').toBe(true);
    expect((await runCodePreview('return 1;', 'javascript', {}, { runner: null })).stage).toBe('unavailable');
    expect((await run('   ')).stage).toBe('compile');
  });
});

describe('Wave 5C preview output matches the production runner', () => {
  const run = (source: string, input: unknown = {}) => runCodePreview(source, 'javascript', input, { runner: inlineRunner });
  const rejected = async (source: string, pattern: RegExp) => {
    const result = await run(source);
    expect(result.stage, source).toBe('run');
    expect(result.ok, source).toBe(false);
    expect(result.stage === 'run' && result.error, source).toMatch(pattern);
  };

  it('rejects an undefined return and undefined property values', async () => {
    await rejected('export default () => undefined', /returned undefined/);
    await rejected('export default () => {}', /returned undefined/);
    await rejected('export default () => ({ a: 1, b: undefined })', /return\.b: undefined is not allowed/);
    await rejected('export default () => [1, undefined]', /return\[1\]: undefined is not allowed/);
  });

  it('rejects non-finite numbers and negative zero', async () => {
    await rejected('export default () => NaN', /NaN is not a JSON number/);
    await rejected('export default () => ({ n: Infinity })', /return\.n: Infinity is not a JSON number/);
    await rejected('export default () => [-Infinity]', /-Infinity is not a JSON number/);
    await rejected('export default () => -0', /-0 is not a JSON number/);
  });

  it('rejects Date, Map, Set, RegExp, class instances, BigInt, functions, and symbols', async () => {
    await rejected('export default () => ({ when: new Date(0) })', /return\.when: Date values are not allowed/);
    await rejected('export default () => new Map()', /Map values are not allowed/);
    await rejected('export default () => new Set([1])', /Set values are not allowed/);
    await rejected('export default () => ({ re: /x/ })', /RegExp values are not allowed/);
    await rejected('class A { constructor() { this.a = 1; } }\nexport default () => new A()', /class instances values are not allowed/);
    await rejected('export default () => ({ big: BigInt(1) })', /BigInt is not allowed/);
    await rejected('export default () => ({ fn() {} })', /functions are not allowed/);
    await rejected('export default () => ({ s: Symbol("x") })', /symbols are not allowed/);
    await rejected('export default () => ({ [Symbol("k")]: 1 })', /symbol keys are not allowed/);
  });

  it('rejects circular references, sparse arrays, accessors, and unsafe keys', async () => {
    await rejected('const a = {}; a.self = a;\nexport default () => a', /return\.self: circular reference/);
    await rejected('const list = []; list.push(list);\nexport default () => list', /circular reference/);
    await rejected('export default () => [1, , 3]', /sparse arrays/);
    await rejected('export default () => ({ get x() { return 1; } })', /getters, setters/);
    await rejected('export default () => JSON.parse(\'{"__proto__": 1}\')', /"__proto__" is not allowed/);
  });

  it('accepts shared non-circular references, null prototypes, and nested plain JSON', async () => {
    const shared = await run('const leaf = { v: 1 };\nexport default () => ({ a: leaf, b: leaf, c: Object.assign(Object.create(null), { d: [true, null, "s", 1.5] }) })');
    expect(returnedValue(shared)).toEqual({ a: { v: 1 }, b: { v: 1 }, c: { d: [true, null, 's', 1.5] } });
  });
});

describe('Wave 5C TypeScript transpile', () => {
  const runTs = (source: string, input: unknown = {}) => runCodePreview(source, 'typescript', input, { runner: inlineRunner });

  it('handles generics, typed destructuring, multi-declarators, non-null, predicates, classes, catch clauses, regex and templates', async () => {
    const source = [
      'interface Row { id: string; qty: number }',
      "type Mode = 'a' | 'b';",
      'class Box<T> { value: T; count = 0; constructor(value: T) { this.value = value; } get(): T { return this.value; } }',
      "function isRow(x: unknown): x is Row { return typeof x === 'object' && x !== null; }",
      'const identity = <T,>(x: T): T => x;',
      'const counts = new Map<string, number>();',
      "let a: number = 1, b: string = 'two';",
      'const { id, qty }: Row = input.row;',
      'const maybe: Row | undefined = input.row;',
      'const sum = maybe!.qty + 1;',
      'const quote = /\'/.test("it\'s");',
      "const paren = /[(]/.test('(');",
      "const at = /@/.test('a@b');",
      'const tpl = `${a} ${b} x: ${id}`;',
      "let caught = '';",
      "try { throw new Error('boom'); } catch (e: unknown) { caught = (e as Error).message; }",
      "counts.set('k', 2);",
      'return { id, qty, a, b, sum, quote, paren, at, tpl, caught, box: new Box<number>(5).get(), same: identity(3), row: isRow(input.row), count: counts.get("k") };',
    ].join('\n');
    expect(returnedValue(await runTs(source, { row: { id: 'r1', qty: 2 } }))).toEqual({
      id: 'r1',
      qty: 2,
      a: 1,
      b: 'two',
      sum: 3,
      quote: true,
      paren: true,
      at: true,
      tpl: '1 two x: r1',
      caught: 'boom',
      box: 5,
      same: 3,
      row: true,
      count: 2,
    });
  });

  it('supports typed default exports and run functions', async () => {
    expect(returnedValue(await runTs('export default function run(input: { n: number }): number { return input.n + 1; }', { n: 1 }))).toBe(2);
    expect(returnedValue(await runTs('function run(input: any): string { return `v${input.n}`; }', { n: 3 }))).toBe('v3');
  });

  it('reports malformed TypeScript with a position', async () => {
    const unclosed = await runTs('function f(a: number {\n  return a;\n}');
    expect(unclosed.stage).toBe('compile');
    const missingType = await runTs('const a: = 1;');
    expect(missingType.stage).toBe('compile');
    const unterminated = await runTs("const a: string = 'oops;\nreturn a;");
    expect(unterminated.stage).toBe('compile');
    if (unterminated.stage === 'compile') expect(unterminated.line).toBe(1);
  });

  it('checks the source limit before loading or transpiling anything', async () => {
    const loader = vi.fn(async () => {
      throw new Error('loader must not run');
    });
    const oversized = `const a: number = 1;\n${'x'.repeat(100 * 1024)}`;
    const result = await runCodePreview(oversized, 'typescript', {}, { runner: inlineRunner, loadTypeScript: loader });
    expect(result.stage).toBe('compile');
    expect(result.stage === 'compile' && result.error).toMatch(/larger than 65536/);
    expect(loader).not.toHaveBeenCalled();
  });

  it('transpiles a source near the limit without quadratic whitespace cleanup', async () => {
    const line = 'value = value + (input.items.length as number);   \n';
    const source = `let value: number = 0;\n${line.repeat(Math.floor((DEFAULT_CODE_PREVIEW_LIMITS.maxSourceChars - 80) / line.length))}return value;`;
    const started = Date.now();
    const result = await runTs(source, { items: [1, 2, 3] });
    expect(returnedValue(result)).toBe(3 * Math.floor((DEFAULT_CODE_PREVIEW_LIMITS.maxSourceChars - 80) / line.length));
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('Wave 5C isolated null-origin sandbox', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds a static srcdoc with the strict CSP, a strict bootstrap, and no nonce or same-origin surface', () => {
    expect(SANDBOX_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
    );
    const srcdoc = buildSandboxSrcdoc();
    expect(srcdoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`);
    expect(srcdoc).not.toContain('allow-same-origin');
    expect(srcdoc).not.toMatch(/nonce/i);
    expect(srcdoc.split('</script>').length - 1).toBe(1);
    expect(buildSandboxBootstrap()).toMatch(/^\(function \(\) \{\n'use strict';/);
    expect(buildPreviewWorkerSource()).toMatch(/^\(function \(\) \{\n'use strict';/);
    const hostile = buildSandboxSrcdoc('</script><script>alert(1)</script>');
    expect(hostile.split('</script>').length - 1).toBe(1);
  });

  it('runs user code in a Blob Worker created by the bootstrap and replies only on the transferred port', () => {
    const blobs = new Map<string, string>();
    const replies: unknown[] = [];
    const events = { terminated: 0, revoked: [] as string[], closed: 0 };
    const listeners: Array<(event: unknown) => void> = [];
    const parent = {};
    class FakeBlob {
      constructor(readonly parts: string[]) {}
    }
    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: unknown = null;
      private readonly scope: Record<string, unknown>;
      constructor(url: string) {
        const prototype = { fetch: () => 'network', importScripts: noop, navigator: {}, postMessage: noop };
        const scope = Object.create(prototype) as Record<string, unknown>;
        scope.postMessage = (data: unknown) => this.onmessage?.({ data });
        this.scope = scope;
        new Function('self', blobs.get(url)!)(scope);
        expect(scope.fetch).toBeUndefined();
        expect(Object.getPrototypeOf(scope).fetch).toBeUndefined();
      }
      postMessage(data: unknown) {
        (this.scope.onmessage as (event: { data: unknown }) => void)({ data });
      }
      terminate() {
        events.terminated += 1;
      }
    }
    const fakeWindow = {
      parent,
      addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.push(listener),
      removeEventListener: (_type: string, listener: (event: unknown) => void) => listeners.splice(listeners.indexOf(listener), 1),
    };
    const fakeUrl = {
      createObjectURL: (blob: FakeBlob) => {
        const url = `blob:null/${blobs.size}`;
        blobs.set(url, blob.parts.join(''));
        return url;
      },
      revokeObjectURL: (url: string) => events.revoked.push(url),
    };
    const port = { postMessage: (message: unknown) => replies.push(message), close: () => (events.closed += 1) };
    new Function('window', 'Blob', 'URL', 'Worker', 'setTimeout', 'clearTimeout', buildSandboxBootstrap())(
      fakeWindow,
      FakeBlob,
      fakeUrl,
      FakeWorker,
      () => 1,
      noop,
    );
    expect(listeners).toHaveLength(1);
    const payload = { type: SANDBOX_HANDSHAKE, request: request('return input.a + 4;', { a: 1 }) };
    listeners[0]!({ source: {}, ports: [port], data: payload });
    listeners[0]!({ source: parent, ports: [], data: payload });
    listeners[0]!({ source: parent, ports: [port], data: { type: 'other' } });
    expect(replies).toHaveLength(0);
    listeners[0]!({ source: parent, ports: [port], data: payload });
    expect(listeners).toHaveLength(0);
    expect(replies).toHaveLength(1);
    const reply = replies[0] as { kind: string; execution: string };
    expect(reply.kind).toBe('execution');
    expect(JSON.parse(reply.execution)).toMatchObject({ ok: true, returnJson: '5' });
    expect(events).toEqual({ terminated: 1, revoked: ['blob:null/0'], closed: 1 });
  });

  it('locks down network, navigation, messaging, and nested-worker globals on the worker scope and its prototypes', () => {
    const sent: unknown[] = [];
    const base = { fetch: noop, XMLHttpRequest: noop, WebSocket: noop, EventSource: noop, importScripts: noop, navigator: {}, Worker: noop };
    const middle = Object.create(base) as Record<string, unknown>;
    middle.postMessage = function (this: unknown, message: unknown) {
      sent.push([this === scope, message]);
    };
    middle.close = noop;
    const scope = Object.create(middle) as Record<string, unknown>;
    const send = lockDownWorkerScope(scope);
    for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'navigator', 'Worker', 'postMessage', 'close']) {
      expect(scope[name], name).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(scope, name)?.configurable, name).toBe(false);
      expect(() => {
        delete scope[name];
      }, name).toThrow(TypeError);
    }
    expect((base as Record<string, unknown>).fetch).toBeUndefined();
    expect(middle.postMessage).toBeUndefined();
    send('done');
    expect(sent).toEqual([[true, 'done']]);
  });

  it('creates a sandbox="allow-scripts" iframe, transfers port2 on load, and settles from port1 replies only', async () => {
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const pending = runner(request('return 5;', { a: 1 }));
    const frame = sandbox.frames[0]!;
    expect(frame.attributes.sandbox).toBe('allow-scripts');
    expect(Object.values(frame.attributes).join(' ')).not.toContain('allow-same-origin');
    expect(frame.srcdoc).toContain(SANDBOX_CSP);
    expect(frame.handshakes).toHaveLength(0);
    frame.load();
    expect(frame.handshakes).toHaveLength(1);
    const handshake = frame.handshakes[0]!;
    expect(handshake.targetOrigin).toBe('*');
    expect(handshake.transfer).toEqual([{ transferable: 1 }]);
    expect(handshake.message).toEqual({ type: SANDBOX_HANDSHAKE, request: { code: 'return 5;', input: { a: 1 }, limits: DEFAULT_CODE_PREVIEW_LIMITS } });
    expect(JSON.stringify(handshake.message)).not.toMatch(/nonce/i);
    sandbox.reply(0, { kind: 'execution', execution: JSON.stringify(okExecution) });
    expect(await pending).toMatchObject({ ok: true, returnJson: '5' });
    expect(frame.removed).toBe(true);
    expect(sandbox.ports[0]!.closed).toBe(true);
    expect(sandbox.ports[0]!.onmessage).toBeNull();
  });

  it('maps worker failures, iframe timeouts, and malformed replies to errors', async () => {
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const malformed = runner(request('return 1;'));
    sandbox.reply(0, { kind: 'execution', execution: '{"ok":"yes"}' });
    expect((await malformed).error).toBe('Preview returned an invalid result');
    const unknown = runner(request('return 1;'));
    sandbox.reply(1, 'hello');
    expect((await unknown).error).toBe('Preview returned an invalid result');
    const failed = runner(request('return 1;'));
    sandbox.reply(2, { kind: 'failure', error: 'Preview worker could not start' });
    expect((await failed).error).toBe('Preview worker could not start');
    const stopped = runner(request('while (true) {}'));
    sandbox.reply(3, { kind: 'timeout' });
    expect((await stopped).error).toBe('Preview stopped after 1500 ms');
    expect(sandbox.frames.every(frame => frame.removed)).toBe(true);
    expect(sandbox.ports.every(port => port.closed)).toBe(true);
  });

  it('removes the iframe and closes the port when the iframe never answers', async () => {
    vi.useFakeTimers();
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const pending = runner({ ...request('while (true) {}'), limits: { ...DEFAULT_CODE_PREVIEW_LIMITS, timeoutMs: 1500 } });
    sandbox.frames[0]!.load();
    vi.advanceTimersByTime(1500 + SANDBOX_GRACE_MS - 1);
    expect(sandbox.frames[0]!.removed).toBe(false);
    vi.advanceTimersByTime(1);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Preview stopped after 1500 ms');
    expect(sandbox.frames[0]!.removed).toBe(true);
    expect(sandbox.ports[0]!.closed).toBe(true);
    sandbox.frames[0]!.load();
    expect(sandbox.frames[0]!.handshakes).toHaveLength(1);
  });

  it('is unavailable without a DOM or MessageChannel and rejects input it cannot clone', async () => {
    expect(createSandboxPreviewRunner(null)).toBeNull();
    const noChannel = createSandboxPreviewRunner(createFakeSandbox({ channel: false }).environment)!;
    expect((await noChannel(request('return 1;'))).error).toMatch(/not available/);
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    expect((await runner(request('return 1;', { big: BigInt(1) }))).error).toMatch(/not JSON serializable/);
    expect(sandbox.frames).toHaveLength(0);
  });
});

describe('Wave 5C CodeNodeEditor input parity', () => {
  const flow: StudioFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'code-demo',
    title: 'Code demo',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'lookup', type: 'noop' },
      { id: 'calc', type: 'code' },
      { id: 'trigger_expr', type: 'code', input: { $expr: 'trigger' } },
      { id: 'expr', type: 'code', input: { $expr: 'steps.lookup.output' } },
      { id: 'literal', type: 'code', input: { fixed: 1 } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'calc' },
      { from: 'lookup', port: 'out', to: 'trigger_expr' },
      { from: 'lookup', port: 'out', to: 'expr' },
      { from: 'lookup', port: 'out', to: 'literal' },
    ],
    pinData: { start: { orderId: 'o1', items: [{ sku: 'a' }] }, lookup: { customer: { tier: 'gold' } } },
  };

  it('passes the evaluated node input and returns null when input is omitted, matching the worker', () => {
    expect(buildPreviewInput(flow, 'calc')).toBeNull();
    expect(buildPreviewInput(flow, 'trigger_expr')).toEqual({ orderId: 'o1', items: [{ sku: 'a' }] });
    expect(buildPreviewInput(flow, 'expr')).toEqual({ customer: { tier: 'gold' } });
    expect(buildPreviewInput(flow, 'literal')).toEqual({ fixed: 1 });
  });

  it('builds suggestions from the exact input and every inserted path resolves in the runner', () => {
    const input = { orderId: 'o1', items: [{ sku: 'a' }], 'bad key': 2, nested: { deep: true } };
    const suggestions = buildInputSuggestions(input);
    expect(suggestions.map(item => item.insertText)).toEqual([
      'input.orderId',
      'input.items',
      'input.items[0]',
      'input.items[0].sku',
      'input["bad key"]',
      'input.nested',
      'input.nested.deep',
    ]);
    for (const suggestion of suggestions) {
      const direct = executeCodePreview(request(`return ${suggestion.insertText};`, input));
      expect(direct.ok, suggestion.insertText).toBe(true);
      expect(direct.returned, suggestion.insertText).toBe(true);
    }
    expect(filterInputSuggestions(suggestions, 'sku')).toHaveLength(1);
    expect(buildInputSuggestions(undefined)).toEqual([]);
    expect(buildInputSuggestions(5).map(item => item.insertText)).toEqual(['input']);
    expect(insertAtSelection('return ;', 7, 7, 'input.orderId')).toEqual({ value: 'return input.orderId;', cursor: 20 });
  });

  it('renders the editor with a language toggle, token spans, and the input field picker', () => {
    const html = renderToStaticMarkup(
      <CodeNodeEditor
        value={'const a = 1;\nreturn "x";'}
        language="typescript"
        onChange={noop}
        onLanguageChange={noop}
        previewInput={{ orderId: 'o1' }}
        runner={inlineRunner}
      />,
    );
    expect(html).toContain('JavaScript');
    expect(html).toContain('TypeScript');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('w5c-tok-keyword');
    expect(html).toContain('w5c-tok-string');
    expect(html).toContain('Run preview');
    expect(html).toContain('input.orderId');
    expect(html).not.toContain('is-plain');
    const compileFailure = renderToStaticMarkup(<CodePreviewOutput result={{ stage: 'compile', ok: false, error: "Unclosed '('", line: 2, column: 3 }} />);
    expect(compileFailure).toContain('line 2, column 3');
  });

  it('falls back to plain visible text above the highlight limit', () => {
    const big = 'a'.repeat(HIGHLIGHT_MAX_CHARS + 1);
    const html = renderToStaticMarkup(
      <CodeNodeEditor value={big} language="javascript" onChange={noop} onLanguageChange={noop} runner={inlineRunner} />,
    );
    expect(html).toContain('is-plain');
    expect(html).not.toContain('w5c-tok-');
    expect(html).not.toContain('w5c-code-highlight');
  });
});

describe('Wave 5C JsonTreeDiff', () => {
  it('classifies added, removed, changed, and unchanged nodes', () => {
    const result = diffJsonTree({ a: 1, b: { c: 2, d: 3 }, gone: true, list: [1, 2] }, { a: 1, b: { c: 9, d: 3 }, fresh: 'x', list: [1, 2, 3] });
    expect(result.stats.added).toBeGreaterThanOrEqual(2);
    expect(result.stats.removed).toBe(1);
    expect(result.stats.changed).toBeGreaterThanOrEqual(1);
    expect(result.stats.unchanged).toBeGreaterThanOrEqual(2);
    expect(result.stats.not_compared).toBe(0);
    const kinds = new Map(result.root.children!.map(child => [child.key, child.kind]));
    expect(kinds.get('a')).toBe('unchanged');
    expect(kinds.get('gone')).toBe('removed');
    expect(kinds.get('fresh')).toBe('added');
    expect(kinds.get('b')).toBe('changed');
    const onlyDifferences = filterDiffTree(result.root, true)!;
    expect(onlyDifferences.children!.some(child => child.key === 'a')).toBe(false);
  });

  it('applies depth and node caps safely', () => {
    const nest = (leaf: string) => {
      let value: unknown = leaf;
      for (let level = 0; level < 40; level += 1) value = { next: value };
      return value;
    };
    const depth = diffJsonTree(nest('a'), nest('b'), { maxDepth: 5 });
    expect(depth.truncated).toBe(true);
    expect(depth.stats.changed).toBeGreaterThanOrEqual(1);
    const wide = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`k${index}`, index]));
    const nodes = diffJsonTree(wide, {}, { maxNodes: 50 });
    expect(nodes.truncated).toBe(true);
    expect(nodes.nodeCount).toBeLessThanOrEqual(60);
    expect(diffJsonTree({ ['__proto__']: 1 }, {}).root).toBeDefined();
  });

  it('classifies nodes as not compared, never changed, when the equality budget runs out', () => {
    const items = Array.from({ length: 300_000 }, (_, index) => index);
    const result = diffJsonTree({ a: { b: { c: items } } }, { a: { b: { c: [...items] } } }, { maxDepth: 2 });
    expect(result.stats.changed).toBe(0);
    expect(result.stats.not_compared).toBeGreaterThanOrEqual(1);
    expect(result.root.kind).toBe('not_compared');
    const differing = diffJsonTree({ a: { b: { c: [1, 2] } } }, { a: { b: { c: [1, 3] } } }, { maxDepth: 2 });
    expect(differing.root.kind).toBe('changed');
    const html = renderToStaticMarkup(<JsonTreeDiff before={{ a: { b: { c: items } } }} after={{ a: { b: { c: [...items] } } }} limits={{ maxDepth: 2 }} />);
    expect(html).toContain('not compared');
  });

  it('never reports 0 changed when the node budget skips a change at index 2,900 of 3,000', () => {
    const before = Array.from({ length: 3000 }, (_, index) => index);
    const after = [...before];
    after[2900] = -1;
    const result = diffJsonTree(before, after);
    expect(result.truncated).toBe(true);
    expect(result.root.kind).toBe('changed');
    expect(result.root.truncated).toBe('nodes');
    const inspected = result.root.children!.length;
    expect(inspected).toBeLessThan(2900);
    expect(result.skipped).toBe(3000 - inspected);
    expect(result.notCompared).toBe(result.stats.not_compared);
    expect(result.notCompared).toBeGreaterThanOrEqual(result.skipped);
    const html = renderToStaticMarkup(<JsonTreeDiff before={before} after={after} />);
    expect(html).toContain(`Not fully compared (${result.notCompared} items skipped)`);
    expect(html).toContain('The values differ in items that were not shown.');
    expect(html).not.toMatch(/(^|[^0-9])0 changed/);
    const equal = diffJsonTree(before, [...before]);
    expect(equal.root.kind).toBe('unchanged');
    expect(equal.skipped).toBe(3000 - equal.root.children!.length);
    const full = diffJsonTree([1, 2], [1, 3]);
    expect(full).toMatchObject({ truncated: false, skipped: 0, notCompared: 0 });
    const fullHtml = renderToStaticMarkup(<JsonTreeDiff before={[1, 2]} after={[1, 3]} />);
    expect(fullHtml).not.toContain('Not fully compared');
  });

  it('truncates very long keys and paths so large keys cannot explode the markup', () => {
    const longKey = 'k'.repeat(200_000);
    const result = diffJsonTree({ [longKey]: { [longKey]: 1 } }, { [longKey]: { [longKey]: 2 } });
    const child = result.root.children![0]!;
    expect(child.key.length).toBeLessThanOrEqual(121);
    expect(child.path.length).toBeLessThan(200);
    const html = renderToStaticMarkup(<JsonTreeDiff before={{ [longKey]: { [longKey]: 1 } }} after={{ [longKey]: { [longKey]: 2 } }} />);
    expect(html.length).toBeLessThan(60_000);
  });

  it('renders collapsible nodes, the differences filter, and path copy', () => {
    const html = renderToStaticMarkup(<JsonTreeDiff before={{ a: 1, b: { c: 2 } }} after={{ a: 1, b: { c: 3 } }} />);
    expect(html).toMatch(/Show only differences/i);
    expect(html).toMatch(/aria-expanded/);
    expect(html).toMatch(/Copy path/i);
    expect(html).toContain('<del');
    expect(html).toContain('<ins');
  });
});

describe('Wave 5C past runs comparison offered in Test results', () => {
  const rawResponse = {
    ok: true,
    flowSlug: 'order-router',
    candidateSource: 'draft',
    results: [
      { runId: 'run_1', startedAt: '2026-12-20T15:30:00.000Z', historicalVersionId: 'v1', branchRouteDiff: { routesMatch: true, historicalNodes: ['a'], candidateNodes: ['a'] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' }, blockedExternalWrites: 2 },
      { runId: 'run_2', startedAt: '2026-12-21T03:05:00.000Z', branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'vip_check', historicalNodes: ['a', 'b'], candidateNodes: ['a', 'c', 'b'], addedNodes: ['c'], removedNodes: [] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' } },
      { runId: 'run_3', inconclusive: true, inconclusiveReasons: ['NO_PINNED_OUTPUT'], branchRouteDiff: {}, statusDiff: {} },
      { runId: 'run_4', startedAt: '2026-12-22T12:00:00.000Z', branchRouteDiff: { routesMatch: true }, statusDiff: { newError: true, candidateErrors: ['boom'] } },
    ],
  };
  const titles = { vip_check: 'Is this a VIP?' };

  function twentyRuns(anotherWay: number, notCompared = 0): ShadowReplayReport {
    const results = Array.from({ length: 20 }, (_, index) => {
      if (index < anotherWay) {
        return { runId: `run_${index}`, startedAt: `2026-12-${String(10 + index).padStart(2, '0')}T14:00:00.000Z`, branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'vip_check' }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' } };
      }
      if (index < anotherWay + notCompared) return { runId: `run_${index}`, inconclusive: true, branchRouteDiff: {}, statusDiff: {} };
      return { runId: `run_${index}`, branchRouteDiff: { routesMatch: true }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' } };
    });
    return normalizeShadowReplayResponse({ ok: true, results });
  }

  const view = (props: Partial<ComponentProps<typeof PastRunsComparisonView>> & Pick<ComponentProps<typeof PastRunsComparisonView>, 'state'>) =>
    renderToStaticMarkup(<PastRunsComparisonView onCompare={noop} stepTitles={titles} {...NEW_YORK} {...props} />);

  it('says the result in plain words: 17 of 20 would go the same way, 3 would go another way', () => {
    const report = twentyRuns(3);
    expect(countPastRuns(report.summary)).toEqual({ total: 20, same: 17, another: 3, notCompared: 0 });
    expect(describePastRuns(report.summary)).toBe('17 of 20 would go the same way. 3 would go another way.');
    expect(describePastRuns(twentyRuns(3, 2).summary)).toBe('15 of 20 would go the same way. 3 would go another way. 2 could not be compared.');
    expect(describePastRuns(twentyRuns(0).summary)).toBe('20 of 20 would go the same way.');
    expect(describePastRuns(normalizeShadowReplayResponse({ ok: true, results: [] }).summary)).toBe('No runs yet');
  });

  it('lists only the runs that go another way, with local time and the step where the way parts', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    const another = runsGoingAnotherWay(report);
    expect(another.map(run => run.runId)).toEqual(['run_2', 'run_4']);
    expect(describeWhereTheWayParts(another[0]!, titles)).toBe('Goes another way at Is this a VIP?');
    expect(describeWhereTheWayParts(another[1]!, titles)).toBe('Would stop with an error');
    const html = view({ state: { phase: 'done', report } });
    expect(html).toContain(NOTHING_IS_SENT);
    expect(html).toContain('1 of 4 would go the same way. 2 would go another way. 1 could not be compared.');
    expect(html).toContain('Goes another way at Is this a VIP?');
    expect(html).toContain(formatLocalDateTime('2026-12-21T03:05:00.000Z', NEW_YORK));
    expect(html).toContain('Dec 20, 2026');
    expect(visibleText(html)).not.toContain('2026-12-21T03:05');
    expect(html).not.toContain('run_1');
    expect(html).not.toContain('run_3');
    expectPlainWords(html);
  });

  it('never gates Publish: no publish button, no checkbox, no dialog', () => {
    const html = view({ state: { phase: 'done', report: twentyRuns(3) } });
    expect(html).not.toMatch(/Publish/i);
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
  });

  it('selecting a row calls onSelectRun with that run so the canvas can show both ways', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    const selected: string[] = [];
    const tree = PastRunsComparisonView({ state: { phase: 'done', report }, stepTitles: titles, onCompare: noop, onSelectRun: run => selected.push(run.runId) });
    const rows = findElements(tree, element => typeof element.props.className === 'string' && element.props.className.startsWith('w5c-past-run') && element.type === 'button');
    expect(rows).toHaveLength(2);
    (rows[0]!.props.onClick as () => void)();
    expect(selected).toEqual(['run_2']);
    const marked = view({ state: { phase: 'done', report }, selectedRunId: 'run_2' });
    expect(marked).toContain('aria-pressed="true"');
  });

  it('switches the entry off with No runs yet when there are no past runs', () => {
    const idle = view({ state: { phase: 'idle' }, pastRunCount: 0 });
    expect(idle).toMatch(/<button[^>]*disabled=""[^>]*><span>No runs yet<\/span><\/button>/);
    const empty = view({ state: { phase: 'done', report: normalizeShadowReplayResponse({ ok: true, results: [] }) } });
    expect(empty).toContain('No runs yet');
    const ready = view({ state: { phase: 'idle' }, pastRunCount: 12 });
    expect(ready).toContain('<span>Compare</span>');
    expect(ready).not.toMatch(/<button[^>]*disabled=""/);
  });

  it('normalizes route, error, and could-not-compare verdicts and keeps where the way parts', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    expect(report.summary).toEqual({ total: 4, matched: 1, diverged: 1, skippedWrites: 2, inconclusive: 1, errors: 1 });
    expect(report.runs.find(run => run.runId === 'run_2')!.divergedAt).toBe('vip_check');
    expect(report.runs.find(run => run.runId === 'run_1')!.divergedAt).toBeUndefined();
    expect(() => normalizeShadowReplayResponse({ ok: false })).toThrow(Wave5cApiError);
    const ordered = normalizeShadowReplayResponse({
      ok: true,
      results: [
        { runId: 'run_a', inconclusive: true, branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'x' }, statusDiff: {} },
        { runId: 'run_b', inconclusive: true, branchRouteDiff: { routesMatch: null }, statusDiff: { newError: true } },
        { runId: 'run_c', inconclusive: true, branchRouteDiff: { routesMatch: null }, statusDiff: {} },
      ],
    });
    expect(ordered.runs.map(run => run.verdict)).toEqual(['inconclusive', 'inconclusive', 'inconclusive']);
    expect(ordered.summary).toMatchObject({ diverged: 0, errors: 0, inconclusive: 3 });
    const unseen = normalizeShadowReplayResponse({ ...rawResponse, summary: { totalReplayed: 6 } });
    expect(countPastRuns(unseen.summary)).toEqual({ total: 6, same: 1, another: 2, notCompared: 3 });
  });

  it('counts an error as another way only when it is new, and never counts a run that cannot be compared', () => {
    const report = normalizeShadowReplayResponse({
      ok: true,
      results: [
        { runId: 'same_failure', branchRouteDiff: { routesMatch: true }, statusDiff: { historicalStatus: 'failed', candidateStatus: 'failed', newError: false, candidateErrors: ['boom'] } },
        { runId: 'new_failure', branchRouteDiff: { routesMatch: true }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'failed', newError: true, candidateErrors: ['boom'] } },
        { runId: 'cannot_compare_failed', inconclusive: true, branchRouteDiff: { routesMatch: true }, statusDiff: { candidateStatus: 'failed', newError: true } },
        { runId: 'cannot_compare_route', inconclusive: true, branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'vip_check' }, statusDiff: {} },
      ],
    });
    expect(report.runs.map(run => [run.runId, run.verdict])).toEqual([
      ['same_failure', 'matched'],
      ['new_failure', 'error'],
      ['cannot_compare_failed', 'inconclusive'],
      ['cannot_compare_route', 'inconclusive'],
    ]);
    expect(countPastRuns(report.summary)).toEqual({ total: 4, same: 1, another: 1, notCompared: 2 });
    expect(runsGoingAnotherWay(report).map(run => run.runId)).toEqual(['new_failure']);
  });

  it('reads step titles from the flow', () => {
    expect(stepTitlesFromFlow({ trigger: { id: 'start', title: 'New order' }, nodes: [{ id: 'vip_check', title: ' Is this a VIP? ' }, { id: 'noop' }] })).toEqual({
      start: 'New order',
      vip_check: 'Is this a VIP?',
    });
  });

  it('posts to the past-run comparison route with a 20 run cap and explains failures in plain words', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createWave5cClient({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return jsonResponse(rawResponse);
      },
    });
    const report = await client.runShadowReplay('order-router', { definition: { slug: 'order-router' }, limit: 500 });
    expect(report.runs).toHaveLength(4);
    expect(calls[0]!.url).toBe('/api/flows/v1/flows/order-router/shadow-replay');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body)).limit).toBe(20);
    await expect(client.runShadowReplay('../etc', {})).rejects.toBeInstanceOf(Wave5cApiError);
    const findings = [{ rule: 'trigger.type', severity: 'error', path: '$.trigger.type', message: 'Unknown trigger type' }];
    const failing = createWave5cClient({ fetch: async () => jsonResponse({ ok: false, error: 'invalid_definition', findings }, 400) });
    const failure = (await failing.runShadowReplay('order-router', { definition: {} }).catch((reason: unknown) => reason)) as Wave5cApiError;
    expect(failure.code).toBe('invalid_definition');
    expect(failure.findings).toEqual(findings);
    const html = view({ state: { phase: 'failed', message: failure.message, findings: failure.findings } });
    expect(html).toContain('The draft is not a valid automation yet.');
    expect(html).toContain('Unknown trigger type');
    expect(html).toContain('Try again');
    expectPlainWords(html);
    const unsafe = createWave5cClient({ fetch: async () => jsonResponse({ ok: false, error: 'shadow_replay_unsafe' }, 409) });
    const unsafeFailure = (await unsafe.runShadowReplay('order-router').catch((reason: unknown) => reason)) as Wave5cApiError;
    expectPlainWords(unsafeFailure.message);
    expect(unsafeFailure.message).toContain('nothing is sent');
  });
});

describe('Wave 5C provenance drawer', () => {
  const definition = {
    schema: 'archway.flows.definition.v1',
    slug: 'order-router',
    title: 'Order router',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'notify', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'notify' }],
  };
  const receiptHash = `sha256:${'e'.repeat(64)}`;
  const bundle = buildRunProvenanceBundle({
    orgId: 'org_alpha',
    flowSlug: 'order-router',
    flowId: 'flow_1',
    flowVersionId: 'ver_7',
    runId: 'run_42',
    workflowId: 'wf_1',
    runStatus: 'succeeded',
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:05.000Z',
    definition,
    triggerPayload: { order_id: 'o_100' },
    steps: [
      { nodeId: 'notify', status: 'succeeded', startedAt: '2026-12-01T10:00:03.000Z', finishedAt: '2026-12-01T10:00:04.000Z', output: { ok: true }, actionId: 'act_2', receiptHash },
      { nodeId: 'start', status: 'succeeded', startedAt: '2026-12-01T10:00:01.000Z', finishedAt: '2026-12-01T10:00:02.000Z', output: { started: true } },
    ],
    signingKey: { keyId: 'k1', secret: 'provenance-test-signing-secret' },
  });

  it('normalizes a real built bundle, sorts the timeline, and flags verification', () => {
    const view = normalizeProvenanceBundle({ ok: true, bundle });
    expect(view.verification).toBe('verified');
    expect(view.bundleDigest).toBe(bundle.bundleDigest);
    expect(view.timeline.map(step => step.nodeId)).toEqual(['start', 'notify']);
    expect(view.timeline[1]!.receiptHash).toBe(receiptHash);
    expect(view.startedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(view.timeline[0]!.startedAt).toBe('2026-12-01T10:00:01.000Z');
    expect('receiptId' in view.timeline[1]!).toBe(false);
    const unsigned = { ...bundle, signature: undefined };
    expect(normalizeProvenanceBundle(unsigned).verification).toBe('unverified');
    expect(() => normalizeProvenanceBundle({ runId: 'x' })).toThrow(Wave5cApiError);
    expect(provenanceBundleFileName('run/../42')).toBe('run-run_.._42.provenance.json');
    expect(buildVerifyBundleCommand(view)).toContain('--expected-key-id k1');
    expect(buildVerifyBundleCommand({ runId: 'run_42' })).toContain('--allow-unsigned');
  });

  it('fetches the run bundle endpoint', async () => {
    const urls: string[] = [];
    const client = createWave5cClient({ fetch: async url => { urls.push(String(url)); return jsonResponse({ ok: true, bundle }); } });
    expect((await client.fetchRunProvenance('run_42')).bundleDigest).toBe(bundle.bundleDigest);
    expect(urls[0]).toBe('/api/flows/v1/runs/run_42/bundle');
  });

  it('distinguishes an unsigned record from an unchecked signature', () => {
    const view = normalizeProvenanceBundle({ ...bundle, signature: undefined });
    const html = renderToStaticMarkup(
      <ProvenanceDrawerView state={{ phase: 'ready', view }} runId="run_42" copyNotice=""
        onCopyCommand={noop} onDownload={noop} onRetry={noop} onClose={noop} {...NEW_YORK} />,
    );
    expect(html).toContain('Not signed');
    expect(html).not.toContain('Not checked');
  });

  it('renders digest, badge, version, receipt hash, copy command, and download', () => {
    const html = renderToStaticMarkup(
      <ProvenanceDrawerView
        state={{ phase: 'ready', view: normalizeProvenanceBundle({ ok: true, bundle }) }}
        runId="run_42"
        copyNotice=""
        onCopyCommand={noop}
        onDownload={noop}
        onRetry={noop}
        onClose={noop}
        {...NEW_YORK}
      />,
    );
    expect(html).toContain(bundle.bundleDigest);
    expect(html).toContain(formatLocalDateTime('2026-12-01T10:00:00.000Z', NEW_YORK));
    expect(html).toContain('Dec 1, 2026, 5:00 AM');
    expect(html).toContain('dateTime="2026-12-01T10:00:00.000Z"');
    expect(html).not.toMatch(/\bUTC\b/);
    expect(html).toContain('ver_7');
    expect(html).toContain('Receipt hash');
    expect(html).toContain(receiptHash);
    expect(html).toContain('No receipt hash');
    expect(html).not.toContain('Action Ledger receipt');
    expect(html).toContain('Run record');
    expect(html).toContain('Steps recorded');
    expect(html).toContain('Copy verification command');
    expect(html).toContain('Download run record');
    expect(html).toMatch(/Verified/);
  });
});

describe('Wave 5C import upgrades', () => {
  const n8nDoc = {
    name: 'Order Sync',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {}, position: [0, 0] },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'GET', url: 'https://api.example.com/orders', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' },
        credentials: { httpHeaderAuth: { id: '1', name: 'Orders API' } },
        position: [200, 0],
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  };

  const account = (profileSlug: string, displayName: string, extra: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
    profileSlug,
    displayName,
    url: `https://${profileSlug}.mcp.example.com/mcp`,
    authKind: 'console_oauth',
    enabled: true,
    status: 'connected',
    credentialRef: `connect:${profileSlug}/api_key`,
    ...extra,
  });
  const flowPreview = () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(n8nDoc), slug: 'order-sync' });
    if (preview.kind !== 'flow' || !preview.definition) throw new Error('Expected flow preview');
    return preview;
  };
  const mapping = (id: string, credentialType: string, credentialName: string, extra: Partial<N8nCredentialMapping> = {}): N8nCredentialMapping => ({
    id,
    n8nNodeId: id,
    n8nNodeName: `Step ${id}`,
    n8nNodeType: 'n8n-nodes-base.slack',
    credentialType,
    credentialName,
    suggestedConnectProfile: 'slack',
    suggestedCredentialRef: 'connect:slack/access_token',
    targetFlowNodeId: `node_${id}`,
    required: true,
    resolved: false,
    ...extra,
  });
  const checklist = (state: ReturnType<typeof resolveImportAccounts>, accounts: readonly ConnectedAccount[] | null) =>
    renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={state.rows}
        developerRows={state.developerRows}
        accountsState={accounts ? { phase: 'ok', accounts } : { phase: 'unavailable', reason: 'Connected accounts are not available.' }}
        connectionsHref="https://console.example.com/connect"
        blockingError={state.blockingError}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );

  it('shows one row per account the file needs with its service, steps, and a menu of connected accounts', () => {
    const preview = flowPreview();
    const needs = groupImportAccountNeeds(preview.credentialMappings);
    expect(needs).toHaveLength(1);
    expect(needs[0]!.serviceLabel).toBe('Orders API');
    expect(needs[0]!.steps.map(step => step.title)).toEqual(['Fetch']);
    const accounts = [account('orders-api', 'Orders API'), account('crm-main', 'CRM')];
    const drafts = seedImportAccountDrafts(preview.credentialMappings, accounts);
    const state = resolveImportAccounts(preview.credentialMappings, accounts, drafts);
    expect(state.rows[0]!.chosen).toBe('orders-api');
    expect(state.rows[0]!.connected).toBe(true);
    const html = checklist(state, accounts);
    expect(html).toContain('Orders API');
    expect(html).toContain('Used by Fetch');
    expect(html).toContain('role="combobox"');
    expect(html).toMatch(/role="combobox"[^>]*>.*Orders API.*<\/button>/);
    expect(html).toContain('1 of 1 chosen');
    const applied = applyImportAccounts(preview.definition!, preview.credentialMappings, accounts, drafts);
    if (!applied.ok) throw new Error(applied.error);
    expect(JSON.stringify(applied.definition)).toContain('connect:orders-api/');
    expect(applied.stepsNeedingAccount).toEqual([]);
    expect(findStepsNeedingAccount(applied.definition, accounts)).toEqual([]);
  });

  it('chooses the account already when exactly one fits, and leaves the choice open when two fit', () => {
    const slack = [mapping('a', 'slackOAuth2Api', 'Shop Slack')];
    expect(serviceLabelFor(slack[0]!)).toBe('Slack');
    const one = [account('slack-main', 'Slack'), account('crm-main', 'CRM')];
    expect(fittingAccounts(groupImportAccountNeeds(slack)[0]!, one).map(item => item.profileSlug)).toEqual(['slack-main']);
    expect(resolveImportAccounts(slack, one, seedImportAccountDrafts(slack, one)).rows[0]!.chosen).toBe('slack-main');
    const two = [account('slack-main', 'Slack'), account('slack-support', 'Slack')];
    const open = resolveImportAccounts(slack, two, seedImportAccountDrafts(slack, two));
    expect(open.rows[0]!.chosen).toBe('');
    expect(open.rows[0]!.fits).toHaveLength(2);
    const chosen = chooseImportAccount(seedImportAccountDrafts(slack, two), open.rows[0]!.need, slack, two[1]!);
    expect(chosen.a).toEqual({ id: 'a', connectProfile: 'slack-support', credentialRef: 'connect:slack-support/api_key' });
    expect(resolveImportAccounts(slack, two, chosen).rows[0]!.connected).toBe(true);
    const disabled = [account('slack-main', 'Slack', { enabled: false })];
    expect(fittingAccounts(groupImportAccountNeeds(slack)[0]!, disabled)).toEqual([]);
  });

  it('offers Connect <Service> when no account fits and keeps connect:profile/key under For developers only', () => {
    const slack = [mapping('a', 'slackOAuth2Api', 'Shop Slack')];
    const state = resolveImportAccounts(slack, [], seedImportAccountDrafts(slack, []));
    const html = checklist(state, []);
    expect(html).toContain('Connect Slack');
    expect(html).toContain('href="https://console.example.com/connect"');
    expect(html).toContain('target="_blank"');
    const developers = html.indexOf('For developers');
    expect(developers).toBeGreaterThan(0);
    expect(html.indexOf('connect:')).toBeGreaterThan(developers);
    expect(html.slice(0, developers)).not.toContain('Connect profile');
    expect(html).toMatch(/<details[^>]*>\s*<summary><span>For developers<\/span>.*?<\/summary>/);
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(buildConnectionsHref('https://console.example.com/base/')).toBe('https://console.example.com/base/connect/federation');
    expect(buildConnectionsHref(undefined)).toBe('/settings');
    expect(buildConnectionsHref('javascript:alert(1)')).toBe('/settings');
  });

  it('never blocks finishing the import into a draft when accounts are missing', () => {
    const preview = flowPreview();
    for (const accounts of [[], null] as const) {
      const drafts = seedImportAccountDrafts(preview.credentialMappings, accounts);
      const state = resolveImportAccounts(preview.credentialMappings, accounts, drafts);
      expect(state.blockingError).toBe('');
      expect(state.stepsNeedingAccount.map(step => step.title)).toEqual(['Fetch']);
      const applied = applyImportAccounts(preview.definition!, preview.credentialMappings, accounts, drafts);
      if (!applied.ok) throw new Error(applied.error);
      expect(applied.definition.nodes).toEqual(preview.definition!.nodes);
      expect(applied.stepsNeedingAccount.map(step => step.nodeId)).toEqual([preview.credentialMappings[0]!.targetFlowNodeId]);
      expect(findStepsNeedingAccount(applied.definition, accounts ?? []).map(step => step.title)).toEqual(['Fetch']);
    }
    const missingHtml = checklist(resolveImportAccounts(preview.credentialMappings, [], seedImportAccountDrafts(preview.credentialMappings, [])), []);
    expect(missingHtml).toContain('1 step still needs an account. The draft opens anyway, and Check lists it. Only publishing waits.');
    const unavailableHtml = checklist(resolveImportAccounts(preview.credentialMappings, null, createCredentialMappingDrafts(preview.credentialMappings)), null);
    expect(unavailableHtml).toContain('You can still finish the import and choose accounts later.');
  });

  it('still rejects raw secrets typed under For developers', () => {
    const preview = flowPreview();
    const drafts = createCredentialMappingDrafts(preview.credentialMappings);
    const first = preview.credentialMappings[0]!;
    const rawSecret = ['sk', 'live', 'ABCDEFGHIJKLMNOP1234567890'].join('_');
    const bad = { ...drafts, [first.id]: { ...drafts[first.id]!, credentialRef: rawSecret } };
    expect(applyCredentialMappingDrafts(preview.definition!, preview.credentialMappings, bad).ok).toBe(false);
    expect(resolveCredentialMappingRows(preview.credentialMappings, bad).rows[0]!.ready).toBe(false);
    const state = resolveImportAccounts(preview.credentialMappings, [], bad);
    expect(state.blockingError).toContain('Fetch');
    expect(applyImportAccounts(preview.definition!, preview.credentialMappings, [], bad).ok).toBe(false);
    expect(checklist(state, [])).toContain('w5c-import-inline-error');
  });

  it('loads connected accounts from GET /v1/connect/bindings and degrades when the route is missing', async () => {
    const urls: string[] = [];
    const client = createWave5cClient({
      fetch: async url => {
        urls.push(String(url));
        return jsonResponse({
          ok: true,
          bindings: [
            { profileSlug: 'crm-main', displayName: 'CRM', url: 'https://mcp.partner-tools.com/mcp', authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key', enabled: true, status: 'ok' },
            { profileSlug: 'BAD SLUG', displayName: 'x' },
          ],
        });
      },
    });
    const result = await client.fetchConnectedAccounts();
    expect(urls).toEqual(['/api/flows/v1/connect/bindings']);
    expect(result).toEqual({
      status: 'ok',
      accounts: [{ profileSlug: 'crm-main', displayName: 'CRM', url: 'https://mcp.partner-tools.com/mcp', authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key', enabled: true, status: 'ok' }],
    });
    expect(normalizeConnectedAccounts({ ok: false }).status).toBe('unavailable');
    const missing = createWave5cClient({ fetch: async () => jsonResponse({ error: 'not_found' }, 404) });
    expect(await missing.fetchConnectedAccounts()).toEqual({ status: 'unavailable', reason: 'Connected accounts are not available on this deployment yet.' });
  });

  it('renders a compact SVG graph before saving', () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(n8nDoc), slug: 'order-sync' });
    if (preview.kind !== 'flow' || !preview.graph) throw new Error('Expected graph');
    const html = renderToStaticMarkup(<ImportGraphPreviewSvg graph={preview.graph} />);
    expect(html).toContain('<svg');
    expect(html).toContain('role="img"');
    expect(html).toContain('w5c-import-graph-node');
    expect(buildImportGraphPreview(preview.definition!)!.nodes.length).toBeGreaterThan(1);
  });

  it('previews Shopify Flow Liquid translation with placeholder warnings', () => {
    const shopifyDoc = {
      name: 'Tag Large Orders',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'tag' },
        {
          id: 'tag',
          type: 'ACTION',
          action: 'shopify:send_http_request',
          properties: { method: 'POST', url: 'https://erp.example.com/orders', body: '{{ order.name }}' },
        },
      ],
    };
    const preview = previewStudioImport({ tab: 'shopify', rawText: JSON.stringify(shopifyDoc), slug: 'tag-large-orders' });
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.liquidTranslations.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(<LiquidTranslationTable rows={preview.liquidTranslations} />);
    expect(html).toContain('In Shopify Flow');
    expect(html).toContain('In this automation');
    expect(html).toContain('{{ order.name }}');
    expectPlainWords(html);
  });
});

describe('Wave 5C trigger tester recent events', () => {
  const trigger: StudioNode = { id: 'start', type: 'webhook', provider: 'shopify' };
  const connections: StudioNode = { id: 'start', type: 'connections_event', eventName: 'shopify_orders_create' };
  const flow = (node: StudioNode): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'order-router',
    title: 'Order router',
    trigger: node,
    nodes: [],
    edges: [],
  });
  const apiBody = {
    ok: true,
    flowSlug: 'order-router',
    eventName: 'shopify/orders/create',
    provider: 'shopify',
    events: [
      { eventId: 'evt_1', receivedAt: '2026-01-02T03:04:05.000Z', eventName: 'shopify/orders/create', topic: 'orders/create', payload: { id: 7, total: '10.00' }, matchedFilter: true, runId: 'run_1' },
      { eventId: 'evt_bad', receivedAt: '2026-01-02T03:04:06.000Z', payload: JSON.parse('{"__proto__": {"x": 1}}') },
      { receivedAt: '2026-01-02T03:04:07.000Z', payload: {} },
    ],
  };
  const recent = (): readonly RecentTriggerEvent[] => {
    const result = normalizeRecentEvents(apiBody);
    if (result.status !== 'ok') throw new Error('Expected ok');
    return result.events;
  };

  it('matches the recent-events response shape and drops unsafe samples', () => {
    const result = normalizeRecentEvents(apiBody);
    if (result.status !== 'ok') throw new Error('Expected ok');
    expect(result.events.map(event => event.eventId)).toEqual(['evt_1']);
    expect(result.events[0]!.topic).toBe('orders/create');
    expect(result.provider).toBe('shopify');
    expect(normalizeRecentEvents({ ok: false }).status).toBe('unavailable');
  });

  it('falls back gracefully when the endpoint is missing', async () => {
    const urls: string[] = [];
    const missing = createWave5cClient({ fetch: async url => { urls.push(String(url)); return jsonResponse({ error: 'not_found' }, 404); } });
    const result = await missing.fetchRecentEvents('order-router');
    expect(result.status).toBe('unavailable');
    expect(urls[0]).toBe('/api/flows/v1/flows/order-router/recent-events');
    const offline = createWave5cClient({ fetch: async () => { throw new TypeError('offline'); } });
    expect((await offline.fetchRecentEvents('order-router')).status).toBe('unavailable');
  });

  it('keeps the real topic as the webhook eventType instead of the provider sample type', () => {
    const [event] = recent();
    const applied = applyRecentEventToDrafts(trigger, event!, 'webhook');
    if (!applied.ok) throw new Error(applied.error);
    expect(applied.patch.mode).toBe('webhook');
    const draft = applied.patch.webhook!;
    expect(draft.eventType).toBe('orders/create');
    expect(JSON.parse(draft.bodyText)).toEqual({ id: 7, total: '10.00' });
    const built = buildWebhookTriggerPayload({ trigger, bodyText: draft.bodyText, headers: draft.headers, deliveryId: draft.deliveryId, eventType: draft.eventType });
    expect(built.ok && built.payload.eventType).toBe('orders/create');
    const sample = buildWebhookTriggerPayload({ trigger, bodyText: '{}', headers: [], deliveryId: '' });
    expect(sample.ok && sample.payload.eventType).not.toBe('orders/create');
  });

  it('never drops sibling fields when the event body has its own body or payload key', () => {
    const applied = applyRecentEventToDrafts(
      trigger,
      { eventId: 'evt_2', topic: 'orders/paid', receivedAt: '', payload: { id: 9, body: 'note', payload: 'inner', customer: { id: 3 } } },
      'webhook',
    );
    if (!applied.ok) throw new Error(applied.error);
    expect(JSON.parse(applied.patch.webhook!.bodyText)).toEqual({ id: 9, body: 'note', payload: 'inner', customer: { id: 3 } });
    expect(applied.patch.webhook!.eventType).toBe('orders/paid');
    const envelope = applyRecentEventToDrafts(
      trigger,
      {
        eventId: 'evt_3',
        topic: 'orders/paid',
        payload: { provider: 'shopify', eventType: 'orders/create', headers: { 'x-shopify-topic': 'orders/create' }, deliveryId: 'del_9', payload: { id: 1 } },
      },
      'webhook',
    );
    if (!envelope.ok) throw new Error(envelope.error);
    expect(envelope.patch.webhook!.eventType).toBe('orders/create');
    expect(envelope.patch.webhook!.deliveryId).toBe('del_9');
    expect(envelope.patch.webhook!.headers.some(row => row.key === 'x-shopify-topic')).toBe(true);
  });

  it('rebuilds the event envelope for connections events and keeps an existing one', () => {
    const [event] = recent();
    const rebuilt = applyRecentEventToDrafts(connections, event!, 'manual');
    if (!rebuilt.ok) throw new Error(rebuilt.error);
    expect(JSON.parse(rebuilt.patch.manual!.payloadText)).toEqual({
      event_id: 'evt_1',
      eventName: 'shopify/orders/create',
      topic: 'orders/create',
      properties: { id: 7, total: '10.00' },
    });
    const existing = applyRecentEventToDrafts(
      connections,
      { eventId: 'evt_4', eventName: 'shopify/orders/create', topic: 'orders/paid', payload: { event_id: 'evt_real', topic: 'orders/create', properties: { id: 1 }, shopDomain: 'a.myshopify.com' } },
      'manual',
    );
    if (!existing.ok) throw new Error(existing.error);
    expect(JSON.parse(existing.patch.manual!.payloadText)).toEqual({
      event_id: 'evt_real',
      eventName: 'shopify/orders/create',
      topic: 'orders/create',
      properties: { id: 1 },
      shopDomain: 'a.myshopify.com',
    });
    const blocked = applyRecentEventToDrafts(connections, { eventId: 'evt_5', payload: { constructor: 1 } }, 'manual');
    expect(blocked.ok).toBe(false);
  });

  it('treats a stored provider envelope without headers as an envelope instead of wrapping it again', () => {
    const stored = { provider: 'shopify', eventType: 'orders/create', payload: { id: 11, total: '5.00' } };
    const applied = applyRecentEventToDrafts(trigger, { eventId: 'evt_6', topic: 'orders/create', payload: stored }, 'webhook');
    if (!applied.ok) throw new Error(applied.error);
    const draft = applied.patch.webhook!;
    expect(JSON.parse(draft.bodyText)).toEqual({ id: 11, total: '5.00' });
    expect(draft.eventType).toBe('orders/create');
    const built = buildWebhookTriggerPayload({ trigger, bodyText: draft.bodyText, headers: draft.headers, deliveryId: draft.deliveryId, eventType: draft.eventType });
    expect(built.ok && built.payload.payload).toEqual({ id: 11, total: '5.00' });
    expect(built.ok && JSON.stringify(built.payload.payload)).not.toContain('provider');
    const plain = applyRecentEventToDrafts(trigger, { eventId: 'evt_7', payload: { provider: 'acme', payload: 'x' } }, 'webhook');
    if (!plain.ok) throw new Error(plain.error);
    expect(JSON.parse(plain.patch.webhook!.bodyText)).toEqual({ provider: 'acme', payload: 'x' });
  });

  it('never invents a connections topic from eventName and keeps real topic, shop, and person context', () => {
    const named = applyRecentEventToDrafts(connections, { eventId: 'evt_8', eventName: 'shopify_orders_create', payload: { id: 1 } }, 'manual');
    if (!named.ok) throw new Error(named.error);
    const namedPin = JSON.parse(named.patch.manual!.payloadText) as Record<string, unknown>;
    expect(namedPin).toEqual({ event_id: 'evt_8', eventName: 'shopify_orders_create', properties: { id: 1 } });
    expect('topic' in namedPin).toBe(false);
    const wrapped = applyRecentEventToDrafts(
      connections,
      { eventId: 'evt_9', eventName: 'shopify_orders_create', payload: { event_id: 'evt_real', properties: { id: 2 } } },
      'manual',
    );
    if (!wrapped.ok) throw new Error(wrapped.error);
    expect('topic' in (JSON.parse(wrapped.patch.manual!.payloadText) as Record<string, unknown>)).toBe(false);
    const normalized = normalizeRecentEvents({
      ok: true,
      eventName: 'shopify_orders_create',
      events: [
        { eventId: 'evt_10', eventName: 'shopify_orders_create', topic: 'orders/create', shopDomain: 'a.myshopify.com', shopId: 42, personKey: 'per_1', payload: { id: 3 } },
      ],
    });
    if (normalized.status !== 'ok') throw new Error('Expected ok');
    const event = normalized.events[0]!;
    expect(event).toMatchObject({ topic: 'orders/create', shopDomain: 'a.myshopify.com', shopId: '42', personKey: 'per_1' });
    const rich = applyRecentEventToDrafts(connections, event, 'manual');
    if (!rich.ok) throw new Error(rich.error);
    expect(JSON.parse(rich.patch.manual!.payloadText)).toEqual({
      event_id: 'evt_10',
      eventName: 'shopify_orders_create',
      topic: 'orders/create',
      shopDomain: 'a.myshopify.com',
      shopId: '42',
      personKey: 'per_1',
      properties: { id: 3 },
    });
    const kept = applyRecentEventToDrafts(
      connections,
      { ...event, payload: { event_id: 'evt_real', topic: 'orders/paid', shopDomain: 'b.myshopify.com', properties: {} } },
      'manual',
    );
    if (!kept.ok) throw new Error(kept.error);
    expect(JSON.parse(kept.patch.manual!.payloadText)).toMatchObject({ topic: 'orders/paid', shopDomain: 'b.myshopify.com', shopId: '42', personKey: 'per_1' });
  });

  it('keeps the separate Recent events tab out of TriggerTesterModal', () => {
    const html = renderToStaticMarkup(<TriggerTesterModal open flow={flow(trigger)} editable onClose={noop} onRunSimulation={noop} />);
    expect(html).not.toContain('Recent events');
    expect(html).not.toContain('Test input source');
    expect(html).not.toContain('Use this event');
    expect(html).toContain('Example event data');
    expect(html).toContain('Event type (optional)');
  });

  it('summarizes a recent event as its name, its local time, and the order number', () => {
    const scrubbed = normalizeRecentEvents({
      ok: true,
      eventName: 'shopify/orders/create',
      events: [
        { eventId: 'evt_20', receivedAt: '2026-12-24T15:04:00.000Z', topic: 'orders/create', payload: { id: 820982911946154500, name: REDACTED_VALUE, order_number: 1042, total_price: '612.00' } },
        { eventId: 'evt_21', receivedAt: '2026-12-24T16:00:00.000Z', topic: 'orders/paid', orderName: '#1043', payload: { id: 2 } },
        { eventId: 'evt_22', receivedAt: '2026-12-24T17:00:00.000Z', topic: 'products/create', payload: { id: 3, name: 'Shirt' } },
      ],
    });
    if (scrubbed.status !== 'ok') throw new Error('Expected ok');
    expect(scrubbed.events.map(event => event.orderName)).toEqual(['#1042', '#1043', undefined]);
    const summary = summarizeRecentEvent(scrubbed.events[0]!, NEW_YORK);
    expect(summary).toEqual({ eventId: 'evt_20', name: 'Order created', time: 'Dec 24, 2026, 10:04 AM', orderName: '#1042', label: 'Order created #1042, Dec 24, 2026, 10:04 AM' });
    expect(summarizeRecentEvent(scrubbed.events[2]!, NEW_YORK).label).toBe('Product created, Dec 24, 2026, 12:00 PM');
  });

  it('formats event names and local times without raw UTC strings', () => {
    expect(formatRecentEventTimestamp('2026-01-02T03:04:05.000Z', NEW_YORK)).toBe('Jan 1, 2026, 10:04 PM');
    expect(formatRecentEventTimestamp('2026-01-02T03:04:05.000Z', { timeZone: 'Asia/Tokyo', locale: 'en-US' })).toBe('Jan 2, 2026, 12:04 PM');
    expect(formatRecentEventTimestamp('2026-01-02T03:04:05.000Z')).not.toMatch(/UTC|T03:04/);
    expect(formatRecentEventTimestamp('')).toBe('Unknown time');
    expect(formatLocalDateTime('2026-01-02T03:04:05.000Z', { timeZone: 'Not/AZone', locale: 'en-US' })).not.toBe('Unknown time');
    expect(describeRecentEvent({ eventId: 'evt_1' })).toBe('Event');
    expect(describeRecentEvent({ eventId: 'evt_1', eventName: 'shopify_orders_create' })).toBe('Order created');
    expect(friendlyEventName('shopify/orders/paid')).toBe('Order paid');
    expect(friendlyEventName('loyalty.points_earned')).toBe('Loyalty points earned');
  });
});

describe('Wave 5C hidden values in recent-event tests', () => {
  const PII_KEYS = new Set(['email', 'phone', 'firstname', 'lastname', 'name', 'company', 'address1', 'address2', 'city', 'zip', 'province', 'note', 'tags']);
  const PII_CONTAINERS = new Set(['customer', 'billingaddress', 'shippingaddress', 'defaultaddress', 'addresses', 'noteattributes']);
  const SAFE_LEAVES = new Set(['id', 'customerid', 'orderid', 'state', 'currency', 'country', 'countrycode', 'createdat', 'updatedat']);
  const key = (text: string) => text.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  function scrubEventPayloadFixture(value: unknown, insidePii = false): unknown {
    if (typeof value === 'string') return insidePii || /@/.test(value) ? REDACTED_VALUE : value;
    if (Array.isArray(value)) return value.map(item => scrubEventPayloadFixture(item, insidePii));
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([field, child]) => {
        const norm = key(field);
        if (insidePii && SAFE_LEAVES.has(norm) && (typeof child !== 'object' || child === null)) return [field, child];
        if (PII_KEYS.has(norm)) return [field, child === null || child === undefined ? child : REDACTED_VALUE];
        return [field, scrubEventPayloadFixture(child, insidePii || PII_CONTAINERS.has(norm))];
      }),
    );
  }

  const order = {
    id: 820982911946154500,
    name: '#1042',
    order_number: 1042,
    total_price: '612.00',
    note: 'Leave at the side door',
    tags: 'vip, wholesale',
    customer: { id: 115310627314723950, first_name: 'Pat', email: 'pat@example.com', tags: 'vip', orders_count: 4 },
    shipping_address: { city: 'Springfield', country_code: 'US' },
  };
  const scrubbed = scrubEventPayloadFixture(order) as Record<string, unknown>;
  const tagsContainVip = { op: 'contains', path: 'customer.tags', value: 'vip', caseInsensitive: true };
  const tagsHaveValue = { op: 'exists', path: 'customer.tags', value: true };
  const branch = (condition: unknown): StudioNode => ({ id: 'vip_check', type: 'branch', title: 'Is this a VIP?', condition });
  const prefix = (condition: Record<string, unknown>) => ({ ...condition, path: `trigger.${String(condition.path)}` });

  it('reproduces review item 0: the kernel answers differently for the same order once tags are hidden', () => {
    expect(scrubbed.customer).toMatchObject({ id: order.customer.id, tags: REDACTED_VALUE, first_name: REDACTED_VALUE, orders_count: 4 });
    expect(scrubbed.order_number).toBe(1042);
    expect(evaluateFilter(tagsContainVip, order)).toBe(true);
    expect(evaluateFilter(tagsContainVip, scrubbed)).toBe(false);
    expect(evaluateFilter(tagsHaveValue, order)).toBe(true);
    expect(evaluateFilter(tagsHaveValue, scrubbed)).toBe(true);
  });

  it('says Can\'t tell for "customer tags contains vip" instead of a false no', () => {
    const result = evaluateTestCondition(tagsContainVip, scrubbed);
    expect(result).toEqual({
      status: 'cant_tell',
      hiddenPaths: ['customer.tags'],
      fields: ['Customer tags'],
      message: "Can't tell. Customer tags are hidden in test data.",
    });
    expect(evaluateTestCondition(tagsContainVip, order)).toEqual({ status: 'decided', value: true });
  });

  it('says Can\'t tell for "customer tags has a value" instead of a misleading yes', () => {
    const result = evaluateTestCondition(tagsHaveValue, scrubbed);
    expect(result.status).toBe('cant_tell');
    if (result.status !== 'cant_tell') return;
    expect(result.message).toBe("Can't tell. Customer tags are hidden in test data.");
    expect(evaluateTestCondition({ op: 'exists', path: 'customer.tags', value: false }, scrubbed).status).toBe('cant_tell');
  });

  it('stops a branch at that step and offers its exits by name', () => {
    const decision = decideTestStep(branch(prefix(tagsContainVip)), { trigger: scrubbed });
    expect(decision).toEqual({
      status: 'cant_tell',
      place: 'branch',
      hiddenPaths: ['trigger.customer.tags'],
      fields: ['Customer tags'],
      message: "Can't tell. Customer tags are hidden in test data.",
      choices: [{ port: 'true', label: 'Yes' }, { port: 'false', label: 'No' }],
    });
    expect(decideTestStep(branch(prefix(tagsContainVip)), { trigger: order })).toEqual({ status: 'decided', port: 'true' });
    expect(decideTestStep(branch(prefix(tagsHaveValue)), { trigger: scrubbed }).status).toBe('cant_tell');
  });

  it('offers the switch cases from the hidden one on, plus the fallback, by their names', () => {
    const node: StudioNode = {
      id: 'route',
      type: 'switch',
      cases: [
        { port: 'big', name: 'Big order', condition: { op: 'eq', path: 'trigger.order_number', value: 1 } },
        { port: 'vip', name: 'VIP', condition: prefix(tagsContainVip) },
        { port: 'gift', label: 'Gift note', condition: { op: 'contains', path: 'trigger.note', value: 'gift' } },
      ],
    };
    const decision = decideTestStep(node, { trigger: scrubbed });
    if (decision.status !== 'cant_tell') throw new Error('Expected cant_tell');
    expect(decision.choices).toEqual([
      { port: 'vip', label: 'VIP' },
      { port: 'gift', label: 'Gift note' },
      { port: 'default', label: 'Otherwise' },
    ]);
    expect(decideTestStep(node, { trigger: order })).toEqual({ status: 'decided', port: 'vip' });
    const first = decideTestStep({ ...node, cases: [{ port: 'big', name: 'Big order', condition: { op: 'eq', path: 'trigger.order_number', value: 1042 } }, ...(node.cases as unknown[])] }, { trigger: scrubbed });
    expect(first).toEqual({ status: 'decided', port: 'big' });
  });

  it('covers the trigger filter, the hold_until filter, names, notes, and shipping addresses', () => {
    const filter = decideTestStep({ type: 'webhook', filter: { op: 'and', children: [{ op: 'starts_with', path: 'customer.first_name', value: 'P' }, { op: 'contains', path: 'note', value: 'door' }] } }, scrubbed, { isTrigger: true });
    if (filter.status !== 'cant_tell') throw new Error('Expected cant_tell');
    expect(filter.place).toBe('trigger_filter');
    expect(filter.message).toBe("Can't tell. Customer first name and note are hidden in test data.");
    expect(filter.choices.map(choice => choice.label)).toEqual(['Starts', 'Does not start']);
    expect(decideTestStep({ type: 'webhook' }, scrubbed, { isTrigger: true })).toEqual({ status: 'decided', port: 'start' });
    const hold = decideTestStep({ type: 'hold_until', filter: { op: 'eq', path: 'shipping_address.city', value: 'Springfield' } }, scrubbed);
    if (hold.status !== 'cant_tell') throw new Error('Expected cant_tell');
    expect(hold.place).toBe('hold_until');
    expect(hold.message).toBe("Can't tell. Shipping address city is hidden in test data.");
    expect(hold.choices.map(choice => choice.port)).toEqual(['matched', 'timeout']);
    expect(decideTestStep({ type: 'hold_until', filter: { op: 'eq', path: 'shipping_address.country_code', value: 'US' } }, scrubbed)).toEqual({ status: 'decided', port: 'matched' });
    expect(decideTestStep({ type: 'wait' }, scrubbed)).toEqual({ status: 'no_condition' });
  });

  it('still answers conditions that read only visible values, and checks formulas for hidden reads', () => {
    expect(evaluateTestCondition({ op: 'gte', path: 'customer.orders_count', value: 3 }, scrubbed)).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition({ op: 'any', path: 'lines', where: { op: 'eq', path: 'name', value: 'x' } }, { lines: [{ name: REDACTED_VALUE }] }).status).toBe('cant_tell');
    const formula = evaluateTestCondition({ $expr: 'trigger.customer.tags.includes("vip")' }, { trigger: scrubbed });
    expect(formula.status).toBe('cant_tell');
    expect(evaluateTestCondition({ $expr: 'trigger.order_number > 1000' }, { trigger: scrubbed })).toEqual({ status: 'formula' });
    expect(decideTestStep(branch({ $expr: 'trigger.order_number > 1000' }), { trigger: scrubbed })).toEqual({ status: 'formula' });
  });

  it('lets your own data fill a hidden value for one test without writing it back', () => {
    const flowNode = branch(prefix(tagsContainVip));
    const nodeBefore = structuredClone(flowNode);
    const dataBefore = structuredClone(scrubbed);
    const overrides = withHiddenOverride(NO_HIDDEN_OVERRIDES, 'trigger.customer.tags', 'vip, wholesale');
    expect(Object.isFrozen(overrides)).toBe(true);
    expect(NO_HIDDEN_OVERRIDES).toEqual({});
    expect(decideTestStep(flowNode, { trigger: scrubbed }, { overrides })).toEqual({ status: 'decided', port: 'true' });
    expect(decideTestStep(flowNode, { trigger: scrubbed }, { overrides: withHiddenOverride(NO_HIDDEN_OVERRIDES, 'trigger.customer.tags', 'wholesale') })).toEqual({ status: 'decided', port: 'false' });
    expect(flowNode).toEqual(nodeBefore);
    expect(scrubbed).toEqual(dataBefore);
    const filled = applyHiddenOverrides({ trigger: scrubbed }, overrides);
    expect((filled.trigger as { customer: { tags: string } }).customer.tags).toBe('vip, wholesale');
    expect(applyHiddenOverrides(scrubbed, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'total_price', '1.00'))).toBe(scrubbed);
    expect(withHiddenOverride(NO_HIDDEN_OVERRIDES, '__proto__.polluted', 1)).toBe(NO_HIDDEN_OVERRIDES);
    expect(withoutHiddenOverride(overrides, 'trigger.customer.tags')).toEqual({});
    expect(decideTestStep(flowNode, { trigger: scrubbed }, { overrides: withoutHiddenOverride(overrides, 'trigger.customer.tags') }).status).toBe('cant_tell');
  });

  it('shows Hidden in place of [redacted] in result tables and JSON', () => {
    expect(maskHiddenValues(scrubbed)).toMatchObject({ name: 'Hidden', note: 'Hidden', customer: { tags: 'Hidden', id: order.customer.id } });
    expect(formatTestValue(REDACTED_VALUE)).toBe('Hidden');
    expect(formatTestValue({ tags: REDACTED_VALUE })).toBe('{"tags":"Hidden"}');
    expect(formatTestValue('Hello [redacted]')).toBe('Hello Hidden');
    expect(formatTestValue(scrubbed)).not.toContain(REDACTED_VALUE);
    expect(friendlyFieldName('trigger.properties.shipping_address.city')).toBe('Shipping address city');
    expect(friendlyFieldName('steps.lookup.output.customer.firstName')).toBe('Customer first name');
    expect(friendlyFieldName('loop.item.note')).toBe('Note');
  });

  it('renders the Can\'t tell prompt with exit buttons and a fill-in that is not saved', () => {
    const decision = decideTestStep(branch(prefix(tagsContainVip)), { trigger: scrubbed });
    if (decision.status !== 'cant_tell') throw new Error('Expected cant_tell');
    const html = renderToStaticMarkup(
      <CantTellPrompt message={decision.message} hiddenPaths={decision.hiddenPaths} choices={decision.choices} onChoose={noop} onFillHiddenValue={noop} />,
    );
    expect(html).toContain('Can&#x27;t tell. Customer tags are hidden in test data.');
    expect(html).toMatch(/<button[^>]*>Yes<\/button>/);
    expect(html).toMatch(/<button[^>]*>No<\/button>/);
    expect(html).toContain('Customer tags for this test');
    expect(html).toContain('is not saved');
    expect(html).not.toContain(REDACTED_VALUE);
    const chosen: string[] = [];
    const tree = CantTellPrompt({ message: decision.message, hiddenPaths: [], choices: decision.choices, onChoose: port => chosen.push(port) });
    const buttons = findElements(tree, element => element.type === 'button');
    (buttons[1]!.props.onClick as () => void)();
    expect(chosen).toEqual(['false']);
  });
});

describe('Wave 5C hygiene', () => {
  const root = join(__dirname, '..', '..');
  const files = [
    'components/CodeNodeEditor.tsx',
    'components/JsonTreeDiff.tsx',
    'components/PastRunsComparisonPanel.tsx',
    'components/HiddenValueParts.tsx',
    'components/use-dialog-focus-trap.ts',
    'components/ProvenanceDrawer.tsx',
    'components/ImportFlowModal.tsx',
    'components/TriggerTesterModal.tsx',
    'lib/code-editor-utils.ts',
    'lib/json-tree-diff.ts',
    'lib/wave5c-api.ts',
    'lib/import-flow.ts',
    'lib/trigger-tester.ts',
    'lib/hidden-test-values.ts',
    'lib/local-time.ts',
  ];
  const cssFiles = ['wave5c.css', ...readdirSync(join(root, 'wave5c.parts')).filter(name => name.endsWith('.css')).map(name => `wave5c.parts/${name}`)];
  const read = (file: string) => readFileSync(join(root, file), 'utf8');

  it('has no comments, suppressions, hex colors, dangerous HTML, or private paths', () => {
    for (const file of files) {
      const source = read(file);
      expect(source, `${file} line comment`).not.toMatch(/^\s*\/\/|[;{}),]\s+\/\/\s/m);
      expect(source, `${file} block comment`).not.toMatch(/\/\*|\{\s*\/\*/);
      expect(source, `${file} todo`).not.toMatch(/\b(TODO|FIXME|XXX)\b/);
      expect(source, `${file} suppression`).not.toMatch(/@ts-(ignore|expect-error|nocheck)|eslint-disable|biome-ignore/);
      expect(source, `${file} html`).not.toContain('dangerouslySetInnerHTML');
      expect(source, `${file} private path`).not.toMatch(/\/Users\/|\/home\/[a-z]/);
      if (file.endsWith('.tsx')) expect(source, `${file} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });

  it('keeps the publish gate out and uses only plain words on screen', () => {
    expect(() => statSync(join(root, 'components/PublishShadowGateModal.tsx'))).toThrow();
    const screens = ['components/PastRunsComparisonPanel.tsx', 'components/ImportFlowModal.tsx', 'components/HiddenValueParts.tsx', 'components/TriggerTesterModal.tsx', 'components/ProvenanceDrawer.tsx'];
    for (const file of screens) {
      const literals = [...read(file).matchAll(/'([^'\\]*)'|>([^<>{}]+)</g)].map(match => match[1] ?? match[2] ?? '').filter(text => /[A-Za-z]{3}/.test(text) && !text.startsWith('../') && !/^[a-z0-9-]+(?: [a-z0-9-]+)*$/.test(text));
      for (const text of literals) {
        for (const word of [/Shadow test/i, /Production baseline/i, /Draft candidate/i, /\bDiverged\b/, /\bInconclusive\b/, /Original Liquid/, /Flows \$expr/, /Publish anyway/, /\bUTC\b/]) {
          expect(text, `${file}: ${text}`).not.toMatch(word);
        }
      }
    }
    expect(read('lib/trigger-tester.ts')).not.toMatch(/\bUTC\b/);
    expect(read('lib/wave5c-api.ts')).not.toMatch(/'[^']*\b(shadow|Shadow)\b[^']*\.'/);
  });

  it('keeps Wave 5C styles on design tokens only', () => {
    for (const file of cssFiles) {
      const source = read(file);
      expect(source, `${file} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source, `${file} rgb`).not.toMatch(/\b(rgb|hsl)a?\(/);
    }
    expect(read('wave5c.css')).toContain('code-events-import.css');
    expect(statSync(join(root, 'wave5c.parts')).isDirectory()).toBe(true);
  });
});
