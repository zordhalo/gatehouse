// Export Claude Code transcripts as scrubbed markdown. ALLOW-LIST exporter, no dependencies.
// Usage: node scripts/export-chat-logs.ts <out-dir> <jsonl...>
//        node scripts/export-chat-logs.ts --self-test
// Emits only: the human's typed prompts, assistant text, one `> tool:` line per tool call, the model
// name per assistant turn. Never: system prompts, tool results, thinking, ids, injected context.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import assert from 'node:assert/strict'

const KEEP_EMAILS = ['pierresarrailh@gmail.com']
const KEEP_EMAIL_SUFFIXES = ['@test.example', '@example.com']

let denyList: string[] | null = null
export function setDenyList(lines: string[] | null): void {
  denyList = lines && lines.map((l) => l.trim().toLowerCase()).filter(Boolean)
}
function deny(): string[] {
  if (denyList === null) {
    const p = join(homedir(), '.gatehouse-deny.txt')
    setDenyList(existsSync(p) ? readFileSync(p, 'utf8').split('\n') : [])
  }
  return denyList as string[]
}

export function redact(s: string): string {
  return s
    .replace(/\/Users\/[^/\s"'`]+/g, '~')
    .replace(/\/(?:private\/)?tmp\/claude-[^\s"'`)\]]*/g, '<scratch>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/whsec_[A-Za-z0-9+/=_-]+/g, '[redacted]')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bgh[po]_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/g, 'postgres://[redacted]')
    .replace(/(?<![0-9A-Za-z])[0-9a-fA-F]{32,}(?![0-9A-Za-z])/g, '[redacted]')
    .replace(
      /\b(password|secret|token|api_key|authorization)(["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer \[redacted\])([^\s"',;]+)/gi,
      '$1$2[redacted]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => {
      const l = m.toLowerCase()
      return KEEP_EMAILS.includes(l) || KEEP_EMAIL_SUFFIXES.some((x) => l.endsWith(x)) ? m : '[email]'
    })
}

// Redact, then apply the deny list per line.
export function scrub(s: string): string {
  const d = deny()
  return redact(s)
    .split('\n')
    .map((line) => (d.some((x) => line.toLowerCase().includes(x)) ? '[redacted line]' : line))
    .join('\n')
}

const SKIP_MARKERS = [
  '<system-reminder>', '<local-command', '<command-name>', '<command-message>', '<command-args>',
  '<teammate-message', '<task-notification', '-hook>', '[Request interrupted',
]

type Block = { type?: string; text?: string; name?: string; input?: Record<string, unknown> }
type Rec = {
  type?: string; isMeta?: boolean; isSidechain?: boolean; timestamp?: string; sessionId?: string
  message?: { id?: string; model?: string; content?: string | Block[] }
}

function userText(r: Rec): string | null {
  const c = r.message?.content
  let parts: string[]
  if (typeof c === 'string') parts = [c]
  else if (Array.isArray(c)) {
    if (c.some((b) => b.type === 'tool_result')) return null
    parts = c.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string)
  } else return null
  const t = parts.join('\n').trim()
  if (!t || SKIP_MARKERS.some((m) => t.includes(m))) return null
  return t
}

function toolSummary(b: Block): string {
  const i = b.input ?? {}
  for (const k of ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query']) {
    const v = i[k]
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim().slice(0, 120)
  }
  return ''
}

const et = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
function toET(ms: number): string {
  const p = Object.fromEntries(et.formatToParts(ms).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`
}

export type Session = {
  id: string; startMs: number; endMs: number; models: string[]
  userTurns: number; assistantTurns: number; toolCalls: number; title: string; md: string
}

export function convert(lines: string[], fallbackId: string): Session {
  const out: string[] = []
  const models = new Set<string>()
  const turnIds = new Set<string>()
  let id = fallbackId, startMs = Infinity, endMs = 0, userTurns = 0, toolCalls = 0
  let title = '', lastMsgId = ''
  for (const line of lines) {
    let r: Rec
    try { r = JSON.parse(line) } catch { continue }
    if (typeof r.sessionId === 'string' && id === fallbackId) id = r.sessionId
    const ms = r.timestamp ? Date.parse(r.timestamp) : NaN
    if (!Number.isNaN(ms)) { startMs = Math.min(startMs, ms); endMs = Math.max(endMs, ms) }
    if (r.isMeta || r.isSidechain) continue
    if (r.type === 'user') {
      const t = userText(r)
      if (t === null) continue
      userTurns++
      lastMsgId = ''
      const s = scrub(t)
      if (!title) title = s.replace(/\s+/g, ' ').trim().slice(0, 80)
      out.push(`## user\n\n${s}\n`)
    } else if (r.type === 'assistant') {
      const c = r.message?.content
      if (!Array.isArray(c)) continue
      const model = r.message?.model
      if (model && model !== '<synthetic>') models.add(model)
      const mid = r.message?.id ?? ''
      const chunks: string[] = []
      for (const b of c) {
        if (b.type === 'text' && b.text?.trim()) chunks.push(scrub(b.text.trim()) + '\n')
        else if (b.type === 'tool_use' && typeof b.name === 'string') {
          toolCalls++
          const sum = scrub(toolSummary(b))
          chunks.push(`> tool: ${scrub(b.name)}${sum ? ` — ${sum}` : ''}\n`)
        }
      }
      if (!chunks.length) continue
      if (mid) turnIds.add(mid)
      if (!mid || mid !== lastMsgId) out.push(`## assistant (${model ?? 'unknown model'})\n`)
      lastMsgId = mid
      out.push(chunks.join('\n'))
    }
  }
  if (!Number.isFinite(startMs)) startMs = endMs = 0
  const header =
    `# Session ${id.slice(0, 8)}\n\n` +
    `Scrubbed export. Included: the human's typed prompts, assistant text, one line per tool call (name and short description), the model per turn. ` +
    `Omitted: thinking, system prompts, injected context and memory files, tool results, hook output, account ids, subagent-internal traffic. ` +
    `Secrets, emails and home paths are redacted.\n\n` +
    `Start ${toET(startMs)} ET, end ${toET(endMs)} ET. Models: ${[...models].join(', ') || 'none'}.\n\n---\n\n`
  return {
    id, startMs, endMs, models: [...models], userTurns, assistantTurns: turnIds.size, toolCalls,
    title: title || '(no user prompt)', md: header + out.join('\n'),
  }
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session'
}
function dur(a: number, b: number): string {
  const m = Math.round((b - a) / 60000)
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

function main(outDir: string, files: string[]): void {
  mkdirSync(outDir, { recursive: true })
  const sessions = files
    .map((f) => convert(readFileSync(f, 'utf8').split('\n').filter(Boolean), basename(f, '.jsonl')))
    .filter((s) => s.startMs > 0)
    .sort((a, b) => a.startMs - b.startMs)
  const rows = ['# Chat log index', '',
    '| # | Session | Start (ET) | End (ET) | Duration | Models | User turns | Assistant turns | Tool calls | Title |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |']
  sessions.forEach((s, i) => {
    const nn = String(i + 1).padStart(2, '0')
    writeFileSync(join(outDir, `${nn}-${toET(s.startMs).slice(0, 10)}-${slug(s.title)}.md`), s.md)
    rows.push(
      `| ${nn} | ${s.id.slice(0, 8)} | ${toET(s.startMs)} | ${toET(s.endMs)} | ${dur(s.startMs, s.endMs)} | ` +
      `${s.models.join(', ')} | ${s.userTurns} | ${s.assistantTurns} | ${s.toolCalls} | ${s.title.replace(/\|/g, '\\|')} |`,
    )
  })
  writeFileSync(join(outDir, 'INDEX.md'), rows.join('\n') + '\n')
  console.log(`exported ${sessions.length} session(s) to ${outDir}`)
}

function selfTest(): void {
  setDenyList(['acme corp'])
  const r = redact
  // each redaction rule
  assert.equal(r('Authorization: Bearer abcdefghijklmnop12345'), 'Authorization: Bearer [redacted]')
  assert.ok(!r('x Bearer abcdefghijklmnop12345').includes('abcdefghij'))
  assert.ok(!r('whsec_AbC123xyz+/=').includes('AbC123'))
  assert.ok(!r('sk-ant-api03-AAAA_bbbb-CCCC').includes('AAAA'))
  assert.ok(!r('key sk-proj1234567890abcd').includes('proj1234'))
  assert.ok(r('task-runner and sk-').includes('task-runner'))
  assert.ok(!r('ghp_abcdefghijklmnopqrstuvwxyz0123456789').includes('abcdef'))
  assert.ok(!r('gho_abcdefghijklmnop').includes('abcdef'))
  assert.ok(!r('github_pat_11AAAA_bbbbCCCC').includes('11AAAA'))
  assert.ok(!r('xoxb-123-456-abcdef').includes('123-456'))
  assert.ok(!r('AKIAABCDEFGHIJKLMNOP').includes('AKIAABCD'))
  assert.ok(!r('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc_DEF-123').includes('eyJhbG'))
  assert.ok(!r('postgres://u:p@h:5432/db?x=1').includes('u:p'))
  assert.ok(!r('postgresql://u:p@h/db').includes('u:p'))
  assert.ok(!r('hash ' + 'a1'.repeat(16)).includes('a1a1a1'))
  assert.ok(r('uuid 123e4567-e89b-12d3-a456-426614174000').includes('123e4567'))
  for (const k of ['password', 'secret', 'token', 'api_key', 'authorization']) {
    assert.ok(!r(`${k}=hunter2hunter2`).includes('hunter2'), k)
    assert.ok(!r(`"${k}": "hunter2hunter2"`).includes('hunter2'), k + ' json')
  }
  assert.ok(!r('mail bob@corp.io now').includes('bob@corp.io'))
  assert.ok(r('pierresarrailh@gmail.com').includes('pierresarrailh@gmail.com'))
  assert.ok(r('a@test.example b@example.com').includes('a@test.example'))
  assert.ok(r('a@test.example b@example.com').includes('b@example.com'))
  assert.equal(r('/Users/alice/proj/x'), '~/proj/x')
  assert.equal(r('see /private/tmp/claude-501/s/1/scratchpad/f.txt ok'), 'see <scratch> ok')
  assert.equal(scrub('hello ACME Corp here\nfine'), '[redacted line]\nfine')

  // skip rules and allow-list
  const j = (o: object) => JSON.stringify(o)
  const base = { sessionId: 'abcd1234-0000', timestamp: '2026-12-05T16:00:00Z' }
  const lines = [
    j({ ...base, type: 'user', message: { content: 'Build the thing, email me@x.io' } }),
    j({ ...base, type: 'user', message: { content: [{ type: 'text', text: 'second prompt' }] } }),
    j({ ...base, type: 'user', message: { content: 'a <system-reminder>x</system-reminder>' } }),
    j({ ...base, type: 'user', message: { content: '<local-command-stdout>x' } }),
    j({ ...base, type: 'user', message: { content: '<command-name>/x</command-name>' } }),
    j({ ...base, type: 'user', message: { content: '<teammate-message from="a">x</teammate-message>' } }),
    j({ ...base, type: 'user', message: { content: '<task-notification>x' } }),
    j({ ...base, type: 'user', message: { content: [{ type: 'tool_result', content: 'SECRETRESULT' }] } }),
    j({ ...base, type: 'user', isMeta: true, message: { content: 'META' } }),
    j({ ...base, type: 'user', isSidechain: true, message: { content: 'SIDECHAIN' } }),
    j({ ...base, type: 'attachment', attachment: { x: 'ATTACH' } }),
    j({ ...base, type: 'system', content: 'SYSTEMREC' }),
    j({ ...base, type: 'api-request-blob', message: { content: [{ type: 'text', text: 'BLOB' }] } }),
    j({ ...base, type: 'assistant', message: { id: 'm1', model: 'claude-x', content: [
      { type: 'thinking', thinking: 'THINKING' }, { type: 'text', text: 'Sure. token=abc12345678' },
      { type: 'tool_use', name: 'Bash', input: { command: 'cat ~/.env && echo ' + 'z'.repeat(300), secretarg: 'FULLINPUT' } },
    ] } }),
    j({ ...base, type: 'assistant', message: { id: 'm1', model: 'claude-x', content: [
      { type: 'tool_use', name: 'Read', input: { description: 'read file', file_path: '/Users/bob/a' } } ] } }),
  ]
  const s = convert(lines, 'fallback')
  assert.equal(s.userTurns, 2)
  assert.equal(s.assistantTurns, 1)
  assert.equal(s.toolCalls, 2)
  assert.deepEqual(s.models, ['claude-x'])
  assert.equal(s.id, 'abcd1234-0000')
  for (const bad of ['SECRETRESULT', 'META', 'SIDECHAIN', 'ATTACH', 'SYSTEMREC', 'BLOB', 'THINKING', 'FULLINPUT', 'me@x.io', 'abc12345678', 'system-reminder'])
    assert.ok(!s.md.includes(bad), `leaked ${bad}`)
  for (const good of ['Build the thing', 'second prompt', 'Sure.', '> tool: Bash — cat ~/.env', '> tool: Read — read file'])
    assert.ok(s.md.includes(good), `missing ${good}`)
  assert.ok(!/z{121}/.test(s.md), 'tool line not truncated to 120')
  assert.equal(toET(Date.parse('2026-12-05T16:00:00Z')), '2026-12-05 11:00:00')
  console.log('self-test ok')
}

const args = process.argv.slice(2)
if (args[0] === '--self-test') {
  try { selfTest() } catch (e) { console.error('self-test FAILED:', (e as Error).message); process.exit(1) }
} else if (args.length >= 2) {
  main(args[0], args.slice(1))
} else if (import.meta.main !== false) {
  console.error('usage: export-chat-logs.ts <out-dir> <jsonl...> | --self-test')
  process.exit(2)
}
