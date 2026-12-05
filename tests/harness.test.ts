// Filesystem checks on the harness itself (no network, no stack). Rows T00-03, T00-17..T00-25, T00-28.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const AGENTS = ['spec-lawyer', 'adversary', 'chaos-engineer', 'grader', 'maintainer', 'load-breaker', 'cryptographer'];

test('T00-03 Node 26 with Temporal', () => {
  assert.equal(Number(process.versions.node.split('.')[0]), 26);
  assert.equal(typeof (globalThis as any).Temporal, 'object');
});

test('T00-17 package.json scripts and module type', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const s of ['typecheck', 'test', 'test:unit', 'test:conc', 'test:slow', 'check', 'stack:up', 'stack:test', 'stack:reset'])
    assert.ok(pkg.scripts[s], `missing script ${s}`);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines.node, '>=26');
});

test('T00-18 tsconfig flags for type stripping', () => {
  const o = JSON.parse(read('tsconfig.json')).compilerOptions;
  for (const k of ['erasableSyntaxOnly', 'allowImportingTsExtensions', 'noEmit', 'strict']) assert.equal(o[k], true, k);
});

test('T00-19 seven read-only reviewer agents', () => {
  for (const name of AGENTS) {
    const src = read(`.claude/agents/${name}.md`);
    const fm = src.split('---')[1];
    assert.match(fm, new RegExp(`^name: ${name}$`, 'm'), `${name} name`);
    assert.match(fm, /^model: sonnet$/m, `${name} model`);
    const tools = fm.match(/^tools: (.*)$/m)?.[1] ?? '';
    assert.ok(!/\bEdit\b/.test(tools), `${name} must not have Edit`);
    assert.match(src, /docs\/reviews\//, `${name} report path`);
  }
});

test('T00-20 addendum skill and settings', () => {
  assert.match(read('.claude/skills/addendum/SKILL.md'), /^name: addendum$/m);
  JSON.parse(read('.claude/settings.json'));
});

test('T00-21 CLAUDE.md carries the locked decisions', () => {
  const c = read('CLAUDE.md');
  for (const s of ['`postgres`', 'Node 26', 'idempotency row -> events -> orders -> ticket_types', 'coerceTypes', 'clock_timestamp', '401 > 404 > 403 > 400 > 409'])
    assert.ok(c.includes(s), `CLAUDE.md missing ${s}`);
  assert.ok(!c.includes('pg` Pool'));
});

test('T00-22 test compose override', () => {
  const y = read('docker-compose.test.yml');
  for (const s of ['ORDER_HOLD_SECONDS: "3"', 'WEBHOOK_RETRY_BASE_SECONDS: "1"', 'WEBHOOK_ALLOWED_HOSTS: "host.docker.internal"', 'host.docker.internal:host-gateway'])
    assert.ok(y.includes(s), s);
});

test('T00-23 checklist ids are unique', () => {
  const ids = [...read('docs/spec-checklist.md').matchAll(/^- \[.\] ([A-Z]+\d+)/gm)].map((m) => m[1]);
  assert.ok(ids.length > 200, `only ${ids.length} rows`);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dupes, []);
});

test('T00-24 relative markdown links resolve', () => {
  const files = [...readdirSync(join(ROOT, 'docs/plan')).map((f) => `docs/plan/${f}`), 'README.md', 'HARNESS.md', 'CLAUDE.md', 'docs/STATUS.md'];
  const broken: string[] = [];
  for (const f of files.filter((f) => f.endsWith('.md'))) {
    for (const m of read(f).matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^[a-z]+:/.test(target) || /[?{}*^$|]/.test(target)) continue; // URLs and regex in code spans
      if (!existsSync(resolve(ROOT, dirname(f), target))) broken.push(`${f} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('T00-25 submission docs have required sections', () => {
  const readme = read('README.md');
  for (const s of ['## Architecture', '## Tests', '## Known limitations']) assert.ok(readme.includes(s), s);
  assert.ok(read('HARNESS.md').includes('## Agent setup'));
  assert.match(read('DECISIONS.md'), /\*\*D1\./);
});

test('T00-28 no ignored artefacts tracked', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n');
  assert.ok(!tracked.some((f) => f.startsWith('node_modules/') || f === '.env' || f === 'tests/load/seed.json'));
});

test('T00-04 erasableSyntaxOnly rejects enum', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-enum-'));
  writeFileSync(join(dir, 'x.ts'), 'export enum E { A }\n');
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...JSON.parse(read('tsconfig.json')).compilerOptions, types: [] }, include: ['x.ts'] }));
  const tsc = join(ROOT, 'node_modules/.bin/tsc');
  assert.throws(() => execFileSync(tsc, ['-p', dir], { stdio: 'pipe' }));
});

test('T00-26 scan-secrets exits 1 on a planted secret and 0 on a clean repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-scan-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(dir, 'ok.ts'), 'const password = input.password;\n');
  git('add', '.');
  execFileSync('bash', [join(ROOT, 'scripts/scan-secrets.sh')], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'compose.yml'), 'POSTGRES_PASSWORD: "hunter2hunter2"\n'); // dev-only planted fixture
  git('add', '.');
  assert.throws(() => execFileSync('bash', [join(ROOT, 'scripts/scan-secrets.sh')], { cwd: dir, stdio: 'pipe' }));
});
