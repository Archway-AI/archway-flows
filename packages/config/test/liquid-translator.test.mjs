import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateKernelExpr, LIQUID_MAX_FILTERS, LIQUID_MAX_OUTPUTS, LIQUID_MAX_TEMPLATE_CHARS, LIQUID_MAX_VARIABLES, LIQUID_SUPPORTED_FILTERS, translateLiquidTemplate } from '../dist/index.js';

const NOW = '2026-12-24T03:04:05.678Z';
const options = {
  resolvePath: path => {
    if (path.startsWith('unknown')) return null;
    const resolved = `trigger.payload.${path.replace(/\[['"]([^'"]+)['"]\]/g, '.$1')}`;
    return path === 'customer.tags' ? { path: resolved, commaSeparatedList: true } : resolved;
  },
  nowPath: 'trigger.receivedAt',
};
const translate = (template, overrides = {}) => translateLiquidTemplate(template, { ...options, ...overrides });

async function render(template, payload = {}, overrides = {}) {
  const translated = translate(template, overrides);
  assert.equal(translated.mode, 'quickjs', JSON.stringify(translated.liquidTranslations));
  const { default: run } = await import(`data:text/javascript,${encodeURIComponent(translated.jsCode)}`);
  const context = { trigger: { receivedAt: NOW, payload } };
  const input = Object.fromEntries(Object.entries(translated.input).map(([key, { $expr }]) => [key, evaluateKernelExpr($expr, context)]));
  const output = run(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(Object.keys(output), ['value']);
  assert.equal(typeof output.value, 'string');
  return output.value;
}
const reason = (template, overrides) => {
  const translated = translate(template, overrides);
  assert.equal(translated.mode, 'unsupported', translated.jsCode);
  assert.equal(translated.jsCode, undefined);
  assert.equal(translated.expression, undefined);
  assert.equal(translated.liquidTranslations.length, 1);
  return translated.liquidTranslations[0].warnings.join(' ');
};

test('a plain variable becomes a native kernel expression', () => {
  for (const [template, expression] of [
    ['{{ order.name }}', 'trigger.payload.order.name'],
    ['{{customer.tags}}', 'trigger.payload.customer.tags'],
    ['{{- order.name -}}', 'trigger.payload.order.name'],
    ['{{ order["name"] }}', 'trigger.payload.order.name'],
  ]) {
    assert.deepEqual(translate(template), {
      mode: 'expr',
      expression,
      liquidTranslations: [{ source: template, targetKind: 'expr', expression, warnings: [] }],
    });
  }
});

test('text without Liquid becomes a quoted literal that evaluates to itself', () => {
  for (const text of ['VIP', "it's \\ fine\n\ttab", '']) {
    const translated = translate(text);
    assert.equal(translated.mode, 'expr');
    assert.equal(evaluateKernelExpr(translated.expression, {}), text);
    assert.deepEqual(translated.liquidTranslations, []);
  }
});

test('the monthly invite tag renders from the trigger event time', async () => {
  const template = 'tp-invited-{{ "now" | date: "%Y-%m" }}';
  assert.equal(await render(template), 'tp-invited-2026-12');
  const translated = translate(template);
  assert.deepEqual(translated.input, { v0: { $expr: 'trigger.receivedAt' } });
  assert.equal(translated.jsCode, translate(template).jsCode);
  assert.doesNotMatch(translated.jsCode, /new Date\(\)|Date\.now|Math\.random|\beval\b|\bFunction\b/);
  assert.match(translated.liquidTranslations[0].warnings.join(' '), /UTC.*event was received/s);
});

test('every supported filter matches Liquid semantics', async () => {
  const cases = [
    ['downcase', '{{ a | downcase }}', { a: 'ABC É' }, 'abc é'],
    ['upcase', '{{ a | upcase }}', { a: 'abc é' }, 'ABC É'],
    ['capitalize', '{{ a | capitalize }}', { a: 'mY GREAT title' }, 'My great title'],
    ['strip', '[{{ a | strip }}]', { a: ' \t x y \n' }, '[x y]'],
    ['lstrip', '[{{ a | lstrip }}]', { a: '  x  ' }, '[x  ]'],
    ['rstrip', '[{{ a | rstrip }}]', { a: '  x  ' }, '[  x]'],
    ['replace', '{{ a | replace: "a", "$&" }}', { a: 'banana' }, 'b$&n$&n$&'],
    ['replace', '{{ a | replace: "a" }}', { a: 'banana' }, 'bnn'],
    ['remove', "{{ a | remove: 'an' }}", { a: 'banana' }, 'ba'],
    ['replace_first', '{{ a | replace_first: "a", "o" }}', { a: 'banana' }, 'bonana'],
    ['remove_first', '{{ a | remove_first: "an" }}', { a: 'banana' }, 'bana'],
    ['split', '{{ a | split: "," | join: "+" }}', { a: 'x,,y,,' }, 'x++y'],
    ['split', '{{ a | split: " " | join: "+" }}', { a: '  x   y ' }, 'x+y'],
    ['split', '{{ a | split: "" | join: "-" }}', { a: 'a😀b' }, 'a-😀-b'],
    ['join', '{{ a | join }}', { a: ['x', 1, ['y']] }, 'x 1 y'],
    ['size', '{{ a | size }}', { a: 'a😀b' }, '3'],
    ['size', '{{ a | size }}', { a: [1, 2] }, '2'],
    ['size', '{{ a | size }}', {}, '0'],
    ['first', '{{ a | first }}', { a: ['x', 'y'] }, 'x'],
    ['last', '{{ a | split: "/" | last }}', { a: 'x/y/z' }, 'z'],
    ['first', '[{{ a | first }}]', { a: [] }, '[]'],
    ['plus', '{{ a | plus: 1 }}', { a: 4 }, '5'],
    ['plus', '{{ a | plus: "0.20" }}', { a: '0.10' }, '0.3'],
    ['plus', '{{ a | plus: 0 }}', { a: '10.00' }, '10.0'],
    ['plus', '{{ a | plus: 2 }}', { a: '12 items' }, '14'],
    ['plus', '{{ a | plus: 2 }}', {}, '2'],
    ['minus', '{{ a | minus: 7 }}', { a: 4 }, '-3'],
    ['times', '{{ a | times: 12 }}', { a: 183.357 }, '2200.284'],
    ['divided_by', '{{ a | divided_by: 7 }}', { a: 20 }, '2'],
    ['divided_by', '{{ a | divided_by: 2 }}', { a: -7 }, '-4'],
    ['divided_by', '{{ a | divided_by: 7.0 }}', { a: 20 }, '2.857142857142857'],
    ['modulo', '{{ a | modulo: 7 }}', { a: 24 }, '3'],
    ['modulo', '{{ a | modulo: 3 }}', { a: -7 }, '2'],
    ['modulo', '{{ a | modulo: 12 }}', { a: 183.357 }, '3.357'],
    ['default', '{{ a | default: "none" }}', { a: '' }, 'none'],
    ['default', '{{ a | default: "none" }}', { a: false }, 'none'],
    ['default', '{{ a | default: "none", allow_false: true }}', { a: false }, 'false'],
    ['default', '{{ a | default: "none" }}', { a: [] }, 'none'],
    ['default', '{{ a | default: "none" }}', { a: 0 }, '0'],
    ['append', '{{ a | append: b }}', { a: 'x', b: 'y' }, 'xy'],
    ['prepend', '{{ a | prepend: "#" }}', { a: 1001 }, '#1001'],
    ['json', '{{ a | json }}', { a: { q: 'say "hi"' } }, '{"q":"say \\"hi\\""}'],
    ['json', '{{ a | json }}', {}, 'null'],
    ['json', '{{ a | plus: 1 | json }}', { a: 1 }, '2'],
    ['url_encode', '{{ a | url_encode }}', { a: "a b&c=(d)*'!~é" }, 'a+b%26c%3D%28d%29%2A%27%21~%C3%A9'],
    ['date', '{{ a | date: "%Y-%m-%d" }}', { a: '2026-12-31T22:30:00-05:00' }, '2027-01-01'],
    ['money', '{{ a | money }}', { a: '1250.5' }, '$1,250.50'],
    ['money', '{{ a | money: "EUR" }}', { a: -19.95 }, '-€19.95'],
    ['money_with_currency', '{{ a | money_with_currency }}', { a: '42.00' }, '$42.00 USD'],
    ['money_with_currency', '{{ a | money_with_currency: "GBP" }}', { a: 99.9 }, '£99.90 GBP'],
    ['money_without_currency', '{{ a | money_without_currency }}', { a: '1250.5' }, '1,250.50'],
    ['round', '{{ a | round }}', { a: 2.7 }, '3'],
    ['round', '{{ a | round: 2 }}', { a: 183.357 }, '183.36'],
    ['floor', '{{ a | floor }}', { a: 4.9 }, '4'],
    ['ceil', '{{ a | ceil }}', { a: 4.1 }, '5'],
    ['abs', '{{ a | abs }}', { a: -17.5 }, '17.5'],
    ['at_least', '{{ a | at_least: 5 }}', { a: 3 }, '5'],
    ['at_most', '{{ a | at_most: 5 }}', { a: 9 }, '5'],
    ['map', '{{ a | map: "sku" | join: "," }}', { a: [{ sku: 'A1' }, { sku: 'B2' }] }, 'A1,B2'],
    ['where', '{{ a | where: "active", true | map: "name" | join: "," }}', { a: [{ name: 'x', active: true }, { name: 'y', active: false }] }, 'x'],
    ['sort', '{{ a | sort | join: "," }}', { a: ['c', 'a', 'b'] }, 'a,b,c'],
    ['sort', '{{ a | sort: "price" | map: "sku" | join: "," }}', { a: [{ sku: 'B', price: 20 }, { sku: 'A', price: 5 }] }, 'A,B'],
    ['uniq', '{{ a | uniq | join: "," }}', { a: ['a', 'b', 'a', 'c'] }, 'a,b,c'],
    ['compact', '{{ a | compact | join: "," }}', { a: ['a', null, 'b', null] }, 'a,b'],
    ['reverse', '{{ a | reverse | join: "," }}', { a: ['a', 'b', 'c'] }, 'c,b,a'],
    ['slice', '{{ a | slice: 1, 3 }}', { a: 'a😀bcde' }, '😀bc'],
    ['slice', '{{ a | slice: -2, 2 | join: "," }}', { a: ['w', 'x', 'y', 'z'] }, 'y,z'],
    ['truncate', '{{ a | truncate: 8 }}', { a: 'Hello world!' }, 'Hello...'],
    ['truncatewords', '{{ a | truncatewords: 2, "…" }}', { a: 'one two three four' }, 'one two…'],
    ['newline_to_br', '{{ a | newline_to_br }}', { a: 'line1\nline2' }, 'line1<br />\nline2'],
    ['strip_html', '{{ a | strip_html }}', { a: '<p>Hello <b>world</b><script>alert(1)</script></p>' }, 'Hello world'],
    ['escape', '{{ a | escape }}', { a: '<a href="x">&\'</a>' }, '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;'],
  ];
  assert.deepEqual([...new Set(cases.map(([name]) => name))].sort(), [...LIQUID_SUPPORTED_FILTERS].sort());
  for (const [name, template, payload, expected] of cases) assert.equal(await render(template, payload), expected, `${name}: ${template}`);
});

test('date supports the common directives and ISO formatting', async () => {
  for (const [format, expected] of [
    ['%Y', '2026'], ['%m', '12'], ['%d', '24'], ['%H', '03'], ['%M', '04'], ['%S', '05'],
    ['%Y-%m-%d', '2026-12-24'],
    ['%Y-%m-%dT%H:%M:%SZ', '2026-12-24T03:04:05Z'],
    ['%FT%T%:z', '2026-12-24T03:04:05+00:00'],
    ['%FT%T.%L%z', '2026-12-24T03:04:05.678+0000'],
    ['%b %-d, %Y at %-I:%M %p %Z', 'Dec 24, 2026 at 3:04 AM UTC'],
    ['%A %B %a %y %j %e %k %l %P %R %D', 'Thursday December Thu 26 358 24  3  3 am 03:04 12/24/26'],
    ['100%% %%F', '100% %F'],
    ['%s', '1798081445'],
  ]) assert.equal(await render(`{{ 'now' | date: '${format}' }}`), expected, format);
  assert.equal(await render('{{ "now" | date: "%s" | minus: 86400 | date: "%F" }}'), '2026-12-23');
  assert.equal(await render('{{ "2024-02-29" | date: "%j" }}'), '060');
  assert.equal(await render('[{{ missing | date: "%Y" }}]'), '[]');
  assert.equal(await render('{{ a | date: "%F %T" }}', { a: 0 }), '1970-01-01 00:00:00');
});

test('mixed templates keep their text, whitespace control and value order', async () => {
  assert.equal(
    await render('Hi {{ first }}, order {{ number | prepend: "#" }}: {{ first | upcase }}', { first: 'Ada', number: 7 }),
    'Hi Ada, order #7: ADA',
  );
  assert.equal(await render('a  {{- x | upcase -}}  b', { x: 'm' }), 'aMb');
  assert.equal(await render('[{{ a }}{{ b }}{{ c }}]', { a: null, b: true, c: ['x', 'y'] }), '[truexy]');
  assert.deepEqual(translate('{{ first | upcase }} {{ first }}').input, { v0: { $expr: 'trigger.payload.first' } });
});

test('comma-separated lists behave as lists', async () => {
  const payload = { customer: { tags: 'vip, wholesale , ' } };
  assert.equal(await render('{{ customer.tags | size }}', payload), '2');
  assert.equal(await render('{{ customer.tags | join: "|" }}', payload), 'vip|wholesale');
  assert.equal(await render('{{ customer.tags | last }}', payload), 'wholesale');
  assert.equal(await render('{{ customer.tags | json }}', payload), '["vip","wholesale"]');
  assert.match(reason('{{ customer.tags | upcase }}'), /cannot be applied to a list/);
  assert.match(reason('Tags: {{ customer.tags }}'), /add a join filter/);
});

test('template text cannot break out of the generated code', async () => {
  const hostile = '`${globalThis.x=1}`"\\";throw 1;//\u2028*/</script>\n';
  const argument = '"+(()=>fail(1))()+"\\';
  assert.equal(await render(`${hostile}{{ a | append: '${argument}' }}`, { a: 'x' }), `${hostile}x${argument}`);
  assert.equal(globalThis.x, undefined);
});

test('values without an exact translation fail at run time instead of changing silently', async () => {
  for (const [template, payload, message] of [
    ['{{ a | divided_by: 0 }}', { a: 1 }, /divided by 0/],
    ['{{ a | times: 1000 }}', { a: Number.MAX_SAFE_INTEGER }, /exact range/],
    ['{{ a | upcase }}', { a: ['x'] }, /list or object/],
    ['{{ a | first }}', { a: 'text' }, /need a list/],
    ['{{ a | date: "%Y" }}', { a: 'now' }, /ISO 8601/],
    ['{{ a | date: "%Y" }}', { a: '2026-02-30' }, /out of range/],
    ['{{ a | replace: b, "x" }}', { a: 'abc', b: '' }, /non-empty search/],
  ]) await assert.rejects(render(template, payload), message, template);
  await assert.rejects(render('{{ "now" | date: "%Y" }}', {}, { nowPath: 'trigger.payload.absent' }), /did not supply its event time/);
});

test('templates outside the supported subset are reported as unsupported', () => {
  for (const [template, expected] of [
    ['{% raw %}x{% endraw %}', /tag "raw" is not supported/],
    ['{% if order %}x', /unclosed "if" tag/],
    ['{% break %}', /only be used inside a "for" loop/],
    ['{{ order.name', /not closed/],
    ['{{ "{}" | upcase }}', /contains braces/],
    ['{{ }}', /missing a value/],
    ['{{ order.name | }}', /missing a value/],
    ['{{ order.name extra }}', /syntax/],
    ['{{ order.items[0].sku | upcase }}', /syntax/],
    ['{{ order.name | unknown_filter }}', /"unknown_filter" is not supported/],
    ['{{ order.name | constructor }}', /"constructor" is not supported/],
    ['{{ order.name | upcase: 1 }}', /wrong number of arguments/],
    ['{{ order.name | append }}', /wrong number of arguments/],
    ['{{ order.name | replace: "", "x" }}', /non-empty search/],
    ['{{ order.name | replace: "a", "\\0" }}', /backslashes/],
    ['{{ order.name | default: "x", other: true }}', /named arguments/],
    ['{{ order.tags.size.extra }}', /cannot be followed by another property/],
    ['{{ unknown.field | upcase }}', /cannot be resolved/],
    ['{{ unknown.field }}', /cannot be resolved/],
    ['{{ order.created_at | date: "%U" }}', /directive "%U"/],
    ['{{ order.created_at | date: "%" }}', /directive that is not supported/],
    ['{{ order.created_at | date: order.format }}', /literal format/],
    ['{{ "yesterday" | date: "%Y" }}', /needs "now"/],
    ['{{ "2026-01-01T23:00:00-05:00" | date: "%d" }}', /needs "now"/],
    ['{{ order.note | upcase | date: "%Y" }}', /before text filters/],
    ['{{ order.name | upcase | first }}', /needs a list/],
    ['\ud800 {{ order.name }}', /invalid Unicode/],
  ]) assert.match(reason(template), expected, template);
  assert.match(reason('{{ "now" | date: "%Y" }}', { nowPath: null }), /no fixed event time/);
});

test('input length and filter count are bounded', async () => {
  const chain = count => `{{ a${' | strip'.repeat(count)} }}`;
  assert.equal(await render(chain(LIQUID_MAX_FILTERS), { a: ' x ' }), 'x');
  assert.match(reason(chain(LIQUID_MAX_FILTERS + 1)), /more than 16 filters/);
  const suffix = '{{ a | upcase }}';
  const fits = 'x'.repeat(LIQUID_MAX_TEMPLATE_CHARS - suffix.length) + suffix;
  assert.equal((await render(fits, { a: 'y' })).length, LIQUID_MAX_TEMPLATE_CHARS - suffix.length + 1);
  const oversized = translate(`x${fits}`);
  assert.equal(oversized.mode, 'unsupported');
  assert.equal(oversized.liquidTranslations[0].source.length, 256);
});

test('raw credentials are refused and never echoed', () => {
  const key = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  for (const template of [`{{ a }} ${key}`, `{{ "${key.slice(0, 8)}" | append: "${key.slice(8)}" }}`]) {
    const translated = translate(template);
    assert.equal(translated.mode, 'unsupported');
    assert.doesNotMatch(JSON.stringify(translated), /abcdefghijklmnop1234/);
  }
});

test('secrets split across literal filters are refused like append', () => {
  const head = ['shpat', ''].join('_');
  const tail = '0123456789abcdef';
  const digits = '1234567890123456';
  for (const template of [
    `{{ '${head}' | append: '${tail}' }}`,
    `{{ '${tail}' | prepend: '${head}' }}`,
    `x{{ '${tail}' | prepend: '${head}' }}`,
    `{{ a | prepend: '${tail}' | prepend: '${head}' }}`,
    `{{ a | prepend: 'x' | append: '${head}' | append: '${tail}' }}`,
    `{{ '${head}Q' | replace: 'Q', '${tail}' }}`,
    `{{ 'shpQat_${tail}' | replace: 'Q', '' }}`,
    `{{ 'shpQat_${tail}' | remove: 'Q' }}`,
    `{{ a | append: 'shpQat_${tail}' | remove: 'Q' }}`,
    `{{ '${tail},shpat' | split: ',' | last | append: '_' | append: '${tail}' }}`,
    `{{ 'shpat,${tail}' | split: ',' | join: '_' }}`,
    `{{ 'SHPAT_${tail.toUpperCase()}' | downcase }}`,
    `{{ '  ${tail}' | lstrip | prepend: '${head}' }}`,
    `{{ a | default: '${tail}' | prepend: '${head}' }}`,
    `{{ a | join: '${tail}' | prepend: '${head}' }}`,
    `{{ nil | default: '${tail}' | prepend: '${head}' }}`,
    `{{ ${digits} | prepend: '${head}' }}`,
    `{{ '${head}' | append: ${digits} }}`,
    `{{ '${head}' | append: 12345678 | append: 12345678 }}`,
    `{{ '${head}' }}{{ ${digits} }}`,
    `${head}{{ 12345678 }}{{ 12345678 }}`,
    `${head}{{ a }}{{ ${digits} }}`,
    `${head}{{ 1234567890123455 | plus: 1 }}`,
    `{{ 2469135780246912 | divided_by: 2 | prepend: '${head}' }}`,
    `{{ '${tail}' | prepend: '${head}' | money }}`,
    `{{ '2026-01-01' | date: '${tail}' | prepend: '${head}' }}`,
    `{{ 'now' | date: '%Y${tail}' | prepend: '${head}' }}`,
    `{{ '2026-01-01' | date: '${head}%Y%m%d%H%M%S%Y' }}`,
  ]) {
    const translated = translate(template);
    assert.equal(translated.mode, 'unsupported', template);
    assert.deepEqual(translated.liquidTranslations, [
      { source: '[redacted]', targetKind: 'unsupported', warnings: ['the template contains a raw credential'] },
    ], template);
  }
});

test('ordinary prefixes and numbers are not mistaken for credentials', async () => {
  assert.equal(await render(`{{ '${['shpat', ''].join('_')}' | append: 12 }}`), ['shpat', '12'].join('_'));
  assert.equal(await render("{{ a | prepend: 'Order #' | append: 1001 }}", { a: 'A' }), 'Order #A1001');
  assert.equal(await render("Bearer {{ a | append: '!' }}", { a: 'x' }), 'Bearer x!');
});

test('constant folding produces the same text as evaluating the filter at run time', async () => {
  for (const [literal, filters] of [
    ["'aBc dEf'", "downcase"], ["'aBc'", 'upcase'], ["'aBc dEf'", 'capitalize'], ["' \u00a0 a \t'", 'strip'],
    ["'  a  '", 'lstrip | append: "|"'], ["'  a  '", 'rstrip | append: "|"'], ["'banana'", 'replace: "an", "o"'],
    ["'banana'", 'replace: "an"'], ["'banana'", 'remove: "a"'], ["'a,b,,'", 'split: "," | join: "-"'],
    ["' a  b '", 'split: " " | join'], ["'ab'", 'split: "" | last'], ["'a,b'", 'split: "," | first'],
    ["'a,b'", 'split: "," | size'], ["'a,b'", 'split: "," | json'], ["'h\u00e9'", 'size'], ["'a b&(c)'", 'url_encode'],
    ["''", 'default: "none"'], ["'x'", 'default: "none"'], ["'say \u0022'", 'json'], ["'b'", 'append: 5'], ["'b'", 'prepend: 1.50'],
    ['7', 'plus: 3'], ['7', 'minus: 9'], ['7', 'times: 1.5'], ['20', 'divided_by: 7'], ['20', 'divided_by: 7.0'],
    ['-7', 'modulo: 3'], ['7', 'plus: 3 | json'], ['12abc', 'plus: 1'],
  ].map(([value, rest]) => [value === '12abc' ? "'12abc'" : value, rest])) {
    const payload = /^-?\d+$/.test(literal) ? Number(literal) : literal.slice(1, -1);
    assert.equal(await render(`{{ ${literal} | ${filters} }}`), await render(`{{ a | ${filters} }}`, { a: payload }), `${literal} | ${filters}`);
  }
  assert.equal(await render('{{ 1.50 | json }}'), '1.50');
  await assert.rejects(render('{{ 1 | divided_by: 0 }}'), /divided by 0/);
});

test('literal expansion is bounded before it is computed', () => {
  const grow = "| replace: 'a', 'aaaaaaaaaaaaaaaaaaaa' ".repeat(12);
  const started = performance.now();
  assert.match(reason(`{{ 'aaaaaaaa' ${grow}}}`), /expand literal text beyond/);
  assert.match(reason(`{{ a | append: 'aaaaaaaa' ${grow}}}`), /expand literal text beyond/);
  assert.ok(performance.now() - started < 1000);
});

test('strip filters trim long whitespace in linear time', async () => {
  const { default: run } = await import(`data:text/javascript,${encodeURIComponent(translate('{{ a | strip }}[{{ a | lstrip }}][{{ a | rstrip }}]').jsCode)}`);
  const spaces = ' '.repeat(80_000);
  for (const [value, expected] of [
    [`${spaces}x`, `x[x][${spaces}x]`],
    [`x${spaces}y`, `x${spaces}y[x${spaces}y][x${spaces}y]`],
    [`x${spaces}`, `x[x${spaces}][x]`],
    [spaces, '[][]'],
  ]) {
    const started = performance.now();
    const { value: output } = run({ v0: value });
    const elapsed = performance.now() - started;
    assert.equal(output === expected, true);
    assert.ok(elapsed < 50, `${elapsed} ms`);
  }
  assert.equal(await render('{{ a | strip }}', { a: '\0\t\n\v\f\r \u00a0x\u00a0 \r\f\v\n\t\0' }), '\u00a0x\u00a0');
});

test('outputs and unique variables are capped with a clear reason', async () => {
  const outputs = (count, body) => Array.from({ length: count }, (_, index) => `{{ ${body(index)} }}`).join('');
  const same = await render(outputs(LIQUID_MAX_OUTPUTS, () => 'a'), { a: 'x' });
  assert.equal(same, 'x'.repeat(LIQUID_MAX_OUTPUTS));
  assert.match(reason(outputs(LIQUID_MAX_OUTPUTS + 1, () => 'a')), /more than 128 outputs/);

  const pairs = count => outputs(count, index => `a${index} | append: b${index}`);
  const full = translate(pairs(LIQUID_MAX_VARIABLES / 2));
  assert.equal(full.mode, 'quickjs');
  assert.equal(Object.keys(full.input).length, LIQUID_MAX_VARIABLES);
  assert.equal(new Set(Object.values(full.input).map(({ $expr }) => $expr)).size, LIQUID_MAX_VARIABLES);
  assert.match(reason(pairs(LIQUID_MAX_VARIABLES / 2 + 1)), /more than 128 different variables/);
});

test('variable binding stays fast for the largest accepted templates', () => {
  const template = Array.from({ length: LIQUID_MAX_OUTPUTS }, (_, output) =>
    `{{ v${output}${Array.from({ length: 10 }, (_, index) => `|append:v${(output + index) % LIQUID_MAX_VARIABLES}`).join('')} }}`,
  ).join('');
  assert.ok(template.length <= LIQUID_MAX_TEMPLATE_CHARS);
  translate(template);
  const started = performance.now();
  const translated = translate(template);
  const elapsed = performance.now() - started;
  assert.equal(translated.mode, 'quickjs');
  assert.equal(Object.keys(translated.input).length, LIQUID_MAX_VARIABLES);
  assert.ok(elapsed < 250, `${elapsed} ms`);
});

test('credentials that only appear once a variable is blank or zero are refused', () => {
  const head = ['shpat', ''].join('_');
  const tail = ['a1b2c3d4e5', 'f6a7b8c9d0'].join('');
  for (const template of [
    `{{ x | times: 0 | plus: 1234567890 | append: "abcdefgh" | prepend: "${head}" }}`,
    `{{ x | append: "${head},!" | split: "," | first }}${tail}`,
    `{{ x | append: "!,${head}" | split: "," | last }}${tail}`,
    `{{ x | append: "${head}QQ${tail}" | split: "QQ" | join: "" }}`,
    `{{ x | plus: 1234567890123456 | prepend: "${head}" }}`,
    `{{ x | divided_by: y | times: 0 | plus: 1234567890123456 | prepend: "${head}" }}`,
    `{{ x | size | plus: 1234567890123456 | prepend: "${head}" }}`,
    `{{ customer.tags | size | times: 0 | plus: 1234567890123456 | prepend: "${head}" }}`,
  ]) {
    const translated = translate(template);
    assert.equal(translated.mode, 'unsupported', template);
    assert.deepEqual(translated.liquidTranslations, [
      { source: '[redacted]', targetKind: 'unsupported', warnings: ['the template contains a raw credential'] },
    ], template);
  }
});

test('probing variables leaves ordinary split and arithmetic templates translatable', async () => {
  assert.equal(await render('{{ a | append: ",z" | split: "," | first }}-{{ b | times: 0 | plus: 1234567890 }}', { a: 'x', b: 4 }), 'x-1234567890');
  assert.equal(await render('{{ a | divided_by: b }}', { a: 8, b: 2 }), '4');
  assert.equal(await render('{{ a | first }}', { a: ['x'] }), 'x');
});

test('Liquid control tags if, elsif, else, unless, for, assign, capture and comment execute accurately', async () => {
  const tier = '{% if order.total >= 500 %}VIP{% elsif order.total >= 100 %}Gold{% else %}Standard{% endif %}';
  assert.equal(await render(tier, { order: { total: '620.00' } }), 'VIP');
  assert.equal(await render(tier, { order: { total: '150.00' } }), 'Gold');
  assert.equal(await render(tier, { order: { total: '49.99' } }), 'Standard');

  const unlessTpl = '{% unless order.note == blank %}Note: {{ order.note }}{% else %}No note{% endunless %}';
  assert.equal(await render(unlessTpl, { order: { note: 'Rush' } }), 'Note: Rush');
  assert.equal(await render(unlessTpl, { order: { note: '   ' } }), 'No note');

  const containsTpl = '{% if customer.tags contains "vip" and order.country == "US" %}priority{% endif %}';
  assert.equal(await render(containsTpl, { customer: { tags: 'vip, wholesale' }, order: { country: 'US' } }), 'priority');
  assert.equal(await render(containsTpl, { customer: { tags: 'retail' }, order: { country: 'US' } }), '');

  const loopTpl = [
    '{%- assign total_qty = 0 -%}',
    '{%- capture items_text -%}',
    '{%- for item in order.items -%}',
    '{%- assign total_qty = total_qty | plus: item.qty -%}',
    '{{ forloop.index }}. {{ item.title }} ({{ item.price | money }}){% unless forloop.last %}, {% endunless %}',
    '{%- else -%}Empty{%- endfor -%}',
    '{%- endcapture -%}',
    '{% comment %}ignored{% endcomment %}',
    '{{ items_text }} [qty={{ total_qty }}]',
  ].join('');
  assert.equal(
    await render(loopTpl, {
      order: {
        items: [
          { title: 'Shirt', qty: 2, price: '29.5' },
          { title: 'Hat', qty: 1, price: '15.00' },
        ],
      },
    }),
    '1. Shirt ($29.50), 2. Hat ($15.00) [qty=3]',
  );
  assert.equal(await render(loopTpl, { order: { items: [] } }), 'Empty [qty=0]');

  const loopOpts = '{% for n in (1..5) offset: 1 limit: 3 reversed %}{% if forloop.first %}[{% endif %}{{ n }}{% if forloop.last %}]{% else %}-{% endif %}{% endfor %}';
  assert.equal(await render(loopOpts, {}), '[4-3-2]');

  const breakContinue = '{% for n in (1..6) %}{% if n == 2 %}{% continue %}{% endif %}{% if n == 5 %}{% break %}{% endif %}{{ n }}{% endfor %}';
  assert.equal(await render(breakContinue, {}), '134');
});

test('.size, .first and .last property access compile safely on paths, comma lists and local variables', async () => {
  assert.equal(await render('{{ customer.tags.size | plus: 1 }}', { customer: { tags: 'vip, b2b' } }), '3');
  assert.equal(await render('{{ customer.tags.first }}-{{ customer.tags.last }}', { customer: { tags: 'vip, mid, b2b' } }), 'vip-b2b');
  assert.equal(await render('{{ order.items.first.sku }}/{{ order.items.last.sku }} ({{ order.items.size }})', { order: { items: [{ sku: 'A' }, { sku: 'B' }] } }), 'A/B (2)');
  assert.equal(await render('{% if order.items.size > 1 %}multi{% else %}single{% endif %}', { order: { items: [1, 2] } }), 'multi');
});

test('secrets split across assign, capture, if branches and new string filters are refused', () => {
  const head = ['shpat', ''].join('_');
  const tail = '0123456789abcdef';
  for (const template of [
    `{% assign a = '${head}' %}{% assign b = '${tail}' %}{{ a | append: b }}`,
    `{% capture k %}{{ '${head}' | append: '${tail}' }}{% endcapture %}{{ k }}`,
    `{% if order.ok %}${head}{% endif %}${tail}`,
    `{{ 'shpQat_${tail}' | remove_first: 'Q' }}`,
    `{{ '${head}Q' | replace_first: 'Q', '${tail}' }}`,
  ]) {
    const translated = translate(template);
    assert.equal(translated.mode, 'unsupported', template);
    assert.deepEqual(translated.liquidTranslations, [
      { source: '[redacted]', targetKind: 'unsupported', warnings: ['the template contains a raw credential'] },
    ], template);
  }
});
