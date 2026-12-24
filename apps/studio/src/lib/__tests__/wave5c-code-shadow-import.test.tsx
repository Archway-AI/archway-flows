import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRunProvenanceBundle } from '../../../../../packages/extensions/src/provenance-bundle';
import { CodeNodeEditor, CodePreviewOutput } from '../../components/CodeNodeEditor';
import { CredentialMappingChecklist, ImportGraphPreviewSvg, LiquidTranslationTable } from '../../components/ImportFlowModal';
import { JsonTreeDiff } from '../../components/JsonTreeDiff';
import { ProvenanceDrawerView } from '../../components/ProvenanceDrawer';
import { ShadowGateView, resolveShadowGateOutcome } from '../../components/PublishShadowGateModal';
import { RecentEventsPanel, TriggerTesterModal } from '../../components/TriggerTesterModal';
import {
  buildInputSuggestions,
  buildPreviewInput,
  buildSandboxSrcdoc,
  createSandboxPreviewRunner,
  executeCodePreview,
  filterInputSuggestions,
  HIGHLIGHT_MAX_CHARS,
  insertAtSelection,
  prepareCodeForExecution,
  runCodePreview,
  tokenizeCode,
  DEFAULT_CODE_PREVIEW_LIMITS,
  SANDBOX_CSP,
  type CodePreviewExecution,
  type CodePreviewRequest,
  type CodePreviewResult,
  type CodePreviewRunner,
  type SandboxEnvironment,
  type SandboxFrame,
  type SandboxMessage,
} from '../code-editor-utils';
import {
  applyCredentialMappingDrafts,
  buildImportGraphPreview,
  createCredentialMappingDrafts,
  previewStudioImport,
  resolveCredentialMappingRows,
} from '../import-flow';
import { diffJsonTree, filterDiffTree } from '../json-tree-diff';
import { applyRecentEventToDrafts, buildWebhookTriggerPayload, describeRecentEvent, formatRecentEventTimestamp } from '../trigger-tester';
import type { StudioFlow, StudioNode } from '../types';
import {
  buildVerifyBundleCommand,
  createWave5cClient,
  normalizeProvenanceBundle,
  normalizeRecentEvents,
  normalizeShadowReplayResponse,
  provenanceBundleFileName,
  Wave5cApiError,
  type RecentTriggerEvent,
} from '../wave5c-api';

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
}

function createFakeSandbox(nonces: string[] = ['nonce-1']) {
  const frames: FakeFrame[] = [];
  let listener: ((message: SandboxMessage) => void) | undefined;
  let issued = 0;
  const environment: SandboxEnvironment = {
    createFrame: () => {
      const frame: FakeFrame = {
        attributes: {},
        srcdoc: '',
        removed: false,
        contentWindow: { frame: frames.length },
        setAttribute(name, value) {
          frame.attributes[name] = value;
        },
        remove() {
          frame.removed = true;
        },
      };
      frames.push(frame);
      return frame;
    },
    attach: noop,
    listen: handler => {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    nonce: () => nonces[Math.min(issued++, nonces.length - 1)] ?? null,
  };
  return {
    environment,
    frames,
    deliver: (message: SandboxMessage) => listener?.(message),
    listening: () => listener !== undefined,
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

  it('caps logs and output, serializes returns, and shadows DOM and network globals', async () => {
    const capped = await runCodePreview('for (let i = 0; i < 500; i += 1) console.log(i);\nreturn "x".repeat(100);', 'javascript', {}, {
      runner: inlineRunner,
      limits: { maxLogEntries: 5, maxOutputChars: 20 },
    });
    expect(capped.stage === 'run' && capped.logs.length).toBe(5);
    expect(capped.stage === 'run' && capped.truncated).toBe(true);
    expect(capped.stage === 'run' && capped.returnJson?.length).toBe(20);
    const probe = await run(
      'return [typeof window, typeof document, typeof globalThis, typeof fetch, typeof XMLHttpRequest, typeof parent, typeof top, typeof process, typeof require];',
    );
    expect(returnedValue(probe)).toEqual(Array(9).fill('undefined'));
    const circular = executeCodePreview(request('const a = {}; a.a = a; return a;'));
    expect(circular.error).toMatch(/serializable/);
    const input = { a: 1 };
    executeCodePreview(request('input.a = 99; return 1;', input));
    expect(input.a).toBe(1);
    expect((await run('return (;')).stage === 'run').toBe(true);
    expect((await run('throw new Error("boom");')).stage === 'run').toBe(true);
    expect((await runCodePreview('return 1;', 'javascript', {}, { runner: null })).stage).toBe('unavailable');
    expect((await run('   ')).stage).toBe('compile');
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

  it('builds a srcdoc with the strict CSP and no network or same-origin surface', () => {
    const srcdoc = buildSandboxSrcdoc(request('return input.a;', { a: 1 }), 'nonce-1');
    expect(SANDBOX_CSP).toBe("default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none'; img-src 'none'; form-action 'none';");
    expect(srcdoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`);
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).not.toContain('allow-same-origin');
    const hostile = buildSandboxSrcdoc(request('return "</script><script>alert(1)</script>";', { html: '</script>' }), 'nonce-1');
    expect(hostile.split('</script>').length - 1).toBe(1);
  });

  it('runs the embedded script, removes itself, and replies with the nonce captured in its closure', () => {
    const srcdoc = buildSandboxSrcdoc(request('return input.a + 4;', { a: 1 }), 'nonce-1');
    const script = srcdoc.slice(srcdoc.indexOf('<script>') + 8, srcdoc.lastIndexOf('</script>'));
    const posted: Array<[unknown, string]> = [];
    const removed: unknown[] = [];
    const fakeWindow = {
      parent: { postMessage: (message: unknown, target: string) => posted.push([message, target]) },
    };
    const fakeDocument = { currentScript: { parentNode: { removeChild: (node: unknown) => removed.push(node) } } };
    new Function('window', 'document', script)(fakeWindow, fakeDocument);
    expect(removed).toHaveLength(1);
    expect(posted).toHaveLength(1);
    const [message, target] = posted[0]!;
    expect(target).toBe('*');
    expect((message as { nonce: string }).nonce).toBe('nonce-1');
    expect(JSON.parse((message as { execution: string }).execution)).toMatchObject({ ok: true, returnJson: '5' });
    expect(Object.keys(fakeWindow)).not.toContain('nonce');
  });

  it('creates a sandbox="allow-scripts" iframe and settles on the first nonce-bound reply from its own window', async () => {
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const pending = runner(request('return 5;'));
    const frame = sandbox.frames[0]!;
    expect(frame.attributes.sandbox).toBe('allow-scripts');
    expect(Object.values(frame.attributes).join(' ')).not.toContain('allow-same-origin');
    expect(frame.srcdoc).toContain(SANDBOX_CSP);
    expect(frame.srcdoc).toContain('nonce-1');
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    const forged = { nonce: 'nonce-1', execution: JSON.stringify(okExecution) };
    sandbox.deliver({ source: { other: true }, origin: 'null', data: forged });
    sandbox.deliver({ source: frame.contentWindow, origin: 'https://studio.example', data: forged });
    sandbox.deliver({ source: frame.contentWindow, origin: 'null', data: { nonce: 'guess', execution: JSON.stringify(okExecution) } });
    sandbox.deliver({ source: null, origin: 'null', data: forged });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(frame.removed).toBe(false);
    sandbox.deliver({ source: frame.contentWindow, origin: 'null', data: forged });
    const result = await pending;
    expect(result).toMatchObject({ ok: true, returnJson: '5' });
    expect(frame.removed).toBe(true);
    expect(sandbox.listening()).toBe(false);
  });

  it('terminates and removes the iframe after the timeout', async () => {
    vi.useFakeTimers();
    const sandbox = createFakeSandbox();
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const pending = runner({ ...request('while (true) {}'), limits: { ...DEFAULT_CODE_PREVIEW_LIMITS, timeoutMs: 1500 } });
    vi.advanceTimersByTime(1499);
    expect(sandbox.frames[0]!.removed).toBe(false);
    vi.advanceTimersByTime(1);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Preview stopped after 1500 ms');
    expect(sandbox.frames[0]!.removed).toBe(true);
    expect(sandbox.listening()).toBe(false);
  });

  it('uses a fresh nonce per run and rejects malformed replies that carry it', async () => {
    const sandbox = createFakeSandbox(['nonce-a', 'nonce-b']);
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    const first = runner(request('return 1;'));
    sandbox.deliver({ source: sandbox.frames[0]!.contentWindow, origin: 'null', data: { nonce: 'nonce-a', execution: '{"ok":"yes"}' } });
    expect((await first).error).toBe('Preview returned an invalid result');
    const second = runner(request('return 2;'));
    expect(sandbox.frames[1]!.srcdoc).toContain('nonce-b');
    expect(sandbox.frames[1]!.srcdoc).not.toContain('nonce-a');
    sandbox.deliver({ source: sandbox.frames[1]!.contentWindow, origin: 'null', data: { nonce: 'nonce-a', execution: JSON.stringify(okExecution) } });
    sandbox.deliver({ source: sandbox.frames[1]!.contentWindow, origin: 'null', data: { nonce: 'nonce-b', execution: JSON.stringify(okExecution) } });
    expect((await second).ok).toBe(true);
  });

  it('is unavailable without a DOM or a nonce source and no longer ships a Blob Worker', async () => {
    expect(createSandboxPreviewRunner(null)).toBeNull();
    const sandbox = createFakeSandbox([]);
    const runner = createSandboxPreviewRunner(sandbox.environment)!;
    expect((await runner(request('return 1;'))).error).toMatch(/secure browser context/);
    const source = readFileSync(join(__dirname, '..', 'code-editor-utils.ts'), 'utf8');
    for (const forbidden of ['new Blob', 'createObjectURL', 'new Worker', 'createWorkerPreviewRunner', 'allow-same-origin']) {
      expect(source, forbidden).not.toContain(forbidden);
    }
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
      { id: 'expr', type: 'code', input: { $expr: 'steps.lookup.output' } },
      { id: 'literal', type: 'code', input: { fixed: 1 } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'calc' },
      { from: 'lookup', port: 'out', to: 'expr' },
      { from: 'lookup', port: 'out', to: 'literal' },
    ],
    pinData: { start: { orderId: 'o1', items: [{ sku: 'a' }] }, lookup: { customer: { tier: 'gold' } } },
  };

  it('passes the evaluated node input, defaulting to the trigger payload', () => {
    expect(buildPreviewInput(flow, 'calc')).toEqual({ orderId: 'o1', items: [{ sku: 'a' }] });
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

describe('Wave 5C shadow replay gate', () => {
  const rawResponse = {
    ok: true,
    flowSlug: 'order-router',
    candidateSource: 'draft',
    results: [
      { runId: 'run_1', historicalVersionId: 'v1', branchRouteDiff: { routesMatch: true, historicalNodes: ['a'], candidateNodes: ['a'] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' }, blockedExternalWrites: 2 },
      { runId: 'run_2', branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'b', historicalNodes: ['a', 'b'], candidateNodes: ['a', 'c', 'b'], addedNodes: ['c'], removedNodes: [] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' } },
      { runId: 'run_3', inconclusive: true, inconclusiveReasons: ['NO_PINNED_OUTPUT'], branchRouteDiff: {}, statusDiff: {} },
      { runId: 'run_4', branchRouteDiff: { routesMatch: true }, statusDiff: { newError: true, candidateErrors: ['boom'] } },
    ],
  };

  const gate = (report: ReturnType<typeof normalizeShadowReplayResponse>, extra: { acknowledged?: boolean; expandedRunIds?: ReadonlySet<string> } = {}) =>
    renderToStaticMarkup(
      <ShadowGateView
        state={{ phase: 'done', report }}
        flowTitle="Order router"
        limit={20}
        publishing={false}
        publishError=""
        onRun={noop}
        onPublish={noop}
        onClose={noop}
        {...extra}
      />,
    );

  it('normalizes the API response into matched, diverged, skipped writes, inconclusive, and errors', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    expect(report.summary).toEqual({ total: 4, matched: 1, diverged: 1, skippedWrites: 2, inconclusive: 1, errors: 1 });
    expect(resolveShadowGateOutcome(report.summary)).toBe('diverged');
    expect(() => normalizeShadowReplayResponse({ ok: false })).toThrow(Wave5cApiError);
    const diverged = report.runs.find(run => run.runId === 'run_2')!;
    expect(diverged.addedNodes).toEqual(['c']);
    expect('versionId' in report.runs[0]!.baseline).toBe(false);
  });

  it('checks divergence and candidate failure before inconclusive', () => {
    const report = normalizeShadowReplayResponse({
      ok: true,
      results: [
        { runId: 'run_a', inconclusive: true, inconclusiveReasons: ['HISTORICAL_REPLAY_RUN'], branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'x' }, statusDiff: {} },
        { runId: 'run_b', inconclusive: true, branchRouteDiff: { routesMatch: null }, statusDiff: { newError: true } },
        { runId: 'run_c', inconclusive: true, branchRouteDiff: { routesMatch: null }, statusDiff: {} },
      ],
    });
    expect(report.runs.map(run => run.verdict)).toEqual(['diverged', 'error', 'inconclusive']);
  });

  it('shows the server divergedRoutes count so 20 of 20 diverged never reads as 0 diverged', () => {
    const results = Array.from({ length: 20 }, (_, index) => ({
      runId: `run_${index}`,
      inconclusive: true,
      inconclusiveReasons: ['HISTORICAL_REPLAY_RUN'],
      branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'notify', historicalNodes: ['a'], candidateNodes: ['a', 'notify'], addedNodes: ['notify'], removedNodes: [] },
      statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' },
    }));
    const report = normalizeShadowReplayResponse({
      ok: true,
      results,
      summary: { totalReplayed: 20, matchingRoutes: 0, divergedRoutes: 20, newErrors: 0, resolvedErrors: 0, inconclusiveRuns: 20, totalBlockedExternalWrites: 0 },
    });
    expect(report.summary.diverged).toBe(20);
    expect(report.summary.total).toBe(20);
    expect(resolveShadowGateOutcome(report.summary)).toBe('diverged');
    const html = gate(report);
    expect(html).toContain('<dt>diverged</dt><dd class="mono">20</dd>');
    expect(html).toContain('20 diverged');
    expect(html).not.toMatch(/(^|[^0-9])0 diverged/);
    expect(html).toContain('+ added notify');
    expect(html).toContain('I reviewed the differences');
  });

  it('requires an explicit acknowledgement for inconclusive runs', () => {
    const report = normalizeShadowReplayResponse({
      ok: true,
      results: [rawResponse.results[0], rawResponse.results[2]],
    });
    expect(resolveShadowGateOutcome(report.summary)).toBe('inconclusive');
    const blocked = gate(report);
    expect(blocked).toContain('I reviewed the inconclusive runs and want to publish anyway');
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*>Publish anyway<\/button>/);
    const acknowledged = gate(report, { acknowledged: true });
    expect(acknowledged).not.toMatch(/<button[^>]*disabled=""[^>]*>Publish anyway<\/button>/);
  });

  it('posts to shadow-replay with a 20 run cap', async () => {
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
    const failing = createWave5cClient({ fetch: async () => jsonResponse({ error: 'nope' }, 403) });
    await expect(failing.runShadowReplay('order-router')).rejects.toMatchObject({ status: 403 });
  });

  it('keeps findings and error codes on the error and shows them in the gate', async () => {
    const findings = [{ rule: 'trigger.type', severity: 'error', path: '$.trigger.type', message: 'Unknown trigger type' }];
    const client = createWave5cClient({ fetch: async () => jsonResponse({ ok: false, error: 'invalid_definition', findings }, 400) });
    const failure = await client.runShadowReplay('order-router', { definition: {} }).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(Wave5cApiError);
    const apiError = failure as Wave5cApiError;
    expect(apiError.code).toBe('invalid_definition');
    expect(apiError.findings).toEqual(findings);
    expect(apiError.message).toMatch(/not a valid flow definition/);
    const secrets = createWave5cClient({ fetch: async () => jsonResponse({ ok: false, error: 'raw_secrets_forbidden' }, 400) });
    const secretFailure = (await secrets.runShadowReplay('order-router', { definition: {} }).catch((reason: unknown) => reason)) as Wave5cApiError;
    expect(secretFailure.code).toBe('raw_secrets_forbidden');
    expect(secretFailure.message).toMatch(/raw secrets/);
    const html = renderToStaticMarkup(
      <ShadowGateView
        state={{ phase: 'failed', message: apiError.message, code: apiError.code!, findings: apiError.findings }}
        flowTitle="Order router"
        limit={20}
        publishing={false}
        publishError=""
        onRun={noop}
        onPublish={noop}
        onClose={noop}
      />,
    );
    expect(html).toContain('invalid_definition');
    expect(html).toContain('Unknown trigger type');
    expect(html).toContain('$.trigger.type');
  });

  it('shows counts, expandable run diffs, and Publish anyway versus Cancel and fix on divergence', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    const html = gate(report, { acknowledged: true, expandedRunIds: new Set(['run_2']) });
    expect(html).toContain('last 20 production runs');
    for (const label of ['matched', 'diverged', 'inconclusive', 'errors']) expect(html).toContain(`<dt>${label}</dt>`);
    expect(html).toMatch(/Skipped writes/i);
    expect(html).toContain('Publish anyway');
    expect(html).toContain('Cancel and fix');
    expect(html).toContain('w5c-diff');
    const clean = gate(normalizeShadowReplayResponse({ ok: true, results: [rawResponse.results[0]] }));
    expect(clean).not.toContain('Publish anyway');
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
      />,
    );
    expect(html).toContain(bundle.bundleDigest);
    expect(html).toContain('ver_7');
    expect(html).toContain('Receipt hash');
    expect(html).toContain(receiptHash);
    expect(html).toContain('No receipt hash');
    expect(html).not.toContain('Action Ledger receipt');
    expect(html).toContain('Copy CLI verify command');
    expect(html).toContain('Download bundle JSON');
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
        parameters: { method: 'GET', url: 'https://api.example.com/orders' },
        credentials: { httpHeaderAuth: { id: '1', name: 'Orders API' } },
        position: [200, 0],
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  };

  it('previews n8n credential mappings, applies Connect references, and rejects raw secrets', () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(n8nDoc), slug: 'order-sync' });
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.credentialMappings.length).toBeGreaterThan(0);
    const drafts = createCredentialMappingDrafts(preview.credentialMappings);
    const resolved = resolveCredentialMappingRows(preview.credentialMappings, drafts);
    expect(resolved.rows).toHaveLength(preview.credentialMappings.length);
    const html = renderToStaticMarkup(<CredentialMappingChecklist rows={resolved.rows} profileConflict={resolved.profileConflict} onChange={noop} />);
    expect(html).toContain('Connect credentials');
    expect(html).toContain('connect:');
    const first = preview.credentialMappings[0]!;
    const applied = applyCredentialMappingDrafts(preview.definition!, preview.credentialMappings, drafts);
    expect(applied.ok).toBe(true);
    const rawSecret = ['sk', 'live', 'ABCDEFGHIJKLMNOP1234567890'].join('_');
    const rejected = applyCredentialMappingDrafts(preview.definition!, preview.credentialMappings, {
      ...drafts,
      [first.id]: { ...drafts[first.id]!, credentialRef: rawSecret },
    });
    expect(rejected.ok).toBe(false);
    const rejectedRows = resolveCredentialMappingRows(preview.credentialMappings, { ...drafts, [first.id]: { ...drafts[first.id]!, credentialRef: rawSecret } });
    expect(rejectedRows.rows[0]!.ready).toBe(false);
    expect(renderToStaticMarkup(<CredentialMappingChecklist rows={rejectedRows.rows} profileConflict="" onChange={noop} />)).toContain('w5c-import-inline-error');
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
    expect(html).toContain('Original Liquid');
    expect(html).toContain('{{ order.name }}');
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

  it('renders the source switcher and the recent events picker inside TriggerTesterModal', () => {
    const modal = (props: Partial<ComponentProps<typeof TriggerTesterModal>>) =>
      renderToStaticMarkup(<TriggerTesterModal open flow={flow(trigger)} editable onClose={noop} onRunSimulation={noop} {...props} />);
    const manual = modal({});
    expect(manual).toContain('Test input source');
    expect(manual).toContain('Sample / Manual');
    expect(manual).toContain('Recent events');
    expect(manual).toContain('Webhook JSON body');
    expect(manual).not.toContain('Use this event');
    const events = recent();
    const picker = modal({ initialSource: 'recent', initialRecentEvents: { phase: 'ok', events, eventName: 'shopify/orders/create' } });
    expect(picker).toContain('Use this event');
    expect(picker).toContain('shopify/orders/create');
    expect(picker).toContain('evt_1');
    expect(picker).toContain('2026-01-02 03:04:05 UTC');
    expect(picker).not.toContain('Webhook JSON body');
    expect(picker).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Run dry-run with payload/s);
    const unavailable = modal({ initialSource: 'recent', initialRecentEvents: { phase: 'unavailable', reason: 'Not available yet.' } });
    expect(unavailable).toContain('Manual JSON and sample payload testing still work.');
    const loading = modal({ initialSource: 'recent' });
    expect(loading).toContain('Loading recent events');
    const empty = renderToStaticMarkup(<RecentEventsPanel state={{ phase: 'ok', events: [] }} onUse={noop} onRefresh={noop} />);
    expect(empty).toContain('No recent events recorded yet');
  });

  it('formats event labels and timestamps', () => {
    expect(formatRecentEventTimestamp('2026-01-02T03:04:05.000Z')).toBe('2026-01-02 03:04:05 UTC');
    expect(formatRecentEventTimestamp('')).toBe('Unknown time');
    expect(describeRecentEvent({ eventId: 'evt_1' })).toBe('Event evt_1');
  });
});

describe('Wave 5C hygiene', () => {
  const root = join(__dirname, '..', '..');
  const files = [
    'components/CodeNodeEditor.tsx',
    'components/JsonTreeDiff.tsx',
    'components/PublishShadowGateModal.tsx',
    'components/ProvenanceDrawer.tsx',
    'components/ImportFlowModal.tsx',
    'components/TriggerTesterModal.tsx',
    'lib/code-editor-utils.ts',
    'lib/json-tree-diff.ts',
    'lib/wave5c-api.ts',
    'lib/import-flow.ts',
    'lib/trigger-tester.ts',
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
