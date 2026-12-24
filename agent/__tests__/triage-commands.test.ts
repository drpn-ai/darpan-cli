// DAR-BE-510: the words darpan-loops calls with a LOOP key: triage facts / sort, change propose, kb search / show,
// conclusions history, usage record. Writes preview without --yes; synthetic ids only.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from '../main.ts'
import { saveConfig } from '../config.ts'
import { COMMANDS, loadAllowedMethods } from '../commands.ts'
import { annotationsFor } from '../mcp.ts'
import { EXIT } from '../rpc.ts'
import { fakeBackend } from './fakeBackend.ts'

const READ = 'facade.AgentReadFacadeServices'
const CHANGE = 'facade.AgentChangeFacadeServices'
const FACTS = `${READ}.get#RunTriageFacts`
const SORT = `${CHANGE}.record#RunTriageSort`
const PROPOSE = `${CHANGE}.propose#AuditChange`
const KB_SEARCH = `${READ}.search#TenantAgentKnowledge`
const KB_ENTRY = `${READ}.get#TenantAgentKnowledgeEntry`
const HISTORY = 'facade.RunConclusionFacadeServices.get#RunConclusionHistory'
const USAGE = `${CHANGE}.record#AgentUsage`

async function go(argv: string[], handlers: Record<string, any> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'darpan-cli-triage-'))
  saveConfig(dir, { current: 'prod', instances: { prod: { url: 'https://api.test', token: 'KEY123', tenant: 'ACME' } } })
  const backend = fakeBackend(handlers)
  const out = await run(argv, { env: { DARPAN_CONFIG_DIR: dir }, fetchImpl: backend.fetchImpl, openUrl: () => {}, sleep: async () => {} })
  return { ...out, ...backend }
}

const sorts = [{ recordKey: 'K1', sort: 'EXISTING_CAUSE', code: 'CONC_1', proposalId: null, reason: 'matches' }]

test('triage facts sends runResultId and maxRows and answers the facts', async () => {
  const r = await go(['triage', 'facts', 'RR_1', '--max', '25'], { [FACTS]: () => ({ ok: true, facts: { claimed: ['K1'], rows: [] } }) })
  assert.equal(r.exitCode, 0, r.stderr)
  assert.deepEqual(r.requests[0]!.params, { runResultId: 'RR_1', maxRows: 25 })
  assert.deepEqual(JSON.parse(r.stdout).facts.claimed, ['K1'])
  const bare = await go(['triage', 'facts', 'RR_1'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.deepEqual(bare.requests[0]!.params, { runResultId: 'RR_1' })
  const bad = await go(['triage', 'facts', 'RR_1', '--max', '0'], { [FACTS]: () => ({ ok: true }) })
  assert.equal(bad.exitCode, EXIT.usage)
  assert.equal(bad.requests.length, 0)
})

test('triage sorts reads a result\'s sorts back, filtered by --sort and capped by --max, and is read-only', async () => {
  const SORTS = `${READ}.get#RunTriageSorts`
  const answer = { ok: true, sorts: { total: 2, counts: { NEW_CAUSE: 1, NOT_SORTED: 1 }, rows: [{ recordKey: 'K1', sort: 'NEW_CAUSE', reason: 'r' }] } }
  const r = await go(['triage', 'sorts', 'RR_1', '--sort', 'new_cause', '--max', '50'], { [SORTS]: () => answer })
  assert.equal(r.exitCode, 0, r.stderr)
  assert.deepEqual(r.requests[0]!.params, { runResultId: 'RR_1', sort: 'NEW_CAUSE', maxRows: 50 })
  assert.equal(JSON.parse(r.stdout).sorts.rows[0].reason, 'r')
  const bare = await go(['triage', 'sorts', 'RR_1'], { [SORTS]: () => answer })
  assert.deepEqual(bare.requests[0]!.params, { runResultId: 'RR_1' })
  const bad = await go(['triage', 'sorts', 'RR_1', '--sort', 'maybe'], { [SORTS]: () => answer })
  assert.equal(bad.exitCode, EXIT.usage)
  assert.equal(bad.requests.length, 0)
  assert.deepEqual(annotationsFor(COMMANDS.find((c) => c.name === 'triage sorts')!), { readOnlyHint: true })
  assert.equal(loadAllowedMethods().find((m) => m.method === SORTS)?.writes, false)
})

test('triage sort previews without --yes and sends source LOOPS, sorts and claimed with it', async () => {
  const args = ['triage', 'sort', 'RR_1', '--sorts', JSON.stringify(sorts), '--claimed', '["K1","K2"]']
  const preview = await go(args, { [SORT]: () => ({ ok: true }) })
  assert.equal(preview.exitCode, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).preview, true)
  assert.equal(preview.requests.length, 0, 'a preview sends nothing')
  const sent = await go([...args, '--yes'], { [SORT]: () => ({ ok: true, stored: 1, released: 1 }) })
  assert.equal(sent.exitCode, 0, sent.stderr)
  assert.deepEqual(sent.requests[0]!.params, { runResultId: 'RR_1', sorts, source: 'LOOPS', claimed: ['K1', 'K2'] })
  assert.equal(JSON.parse(sent.stdout).stored, 1)
})

test('triage sort needs --sorts and --claimed (an empty claimed list is allowed), both lists', async () => {
  const none = await go(['triage', 'sort', 'RR_1', '--claimed', '[]', '--yes'], { [SORT]: () => ({ ok: true }) })
  assert.equal(none.exitCode, EXIT.usage)
  const noClaimed = await go(['triage', 'sort', 'RR_1', '--sorts', '[]', '--yes'], { [SORT]: () => ({ ok: true }) })
  assert.equal(noClaimed.exitCode, EXIT.usage)
  const notList = await go(['triage', 'sort', 'RR_1', '--sorts', '{"a":1}', '--claimed', '[]', '--yes'], { [SORT]: () => ({ ok: true }) })
  assert.equal(notList.exitCode, EXIT.usage)
  const ok = await go(['triage', 'sort', 'RR_1', '--sorts', '[]', '--claimed', '[]', '--yes'], { [SORT]: () => ({ ok: true, stored: 0, released: 0 }) })
  assert.equal(ok.exitCode, 0, ok.stderr)
  assert.deepEqual(ok.requests[0]!.params, { runResultId: 'RR_1', sorts: [], source: 'LOOPS', claimed: [] })
  for (const r of [none, noClaimed, notList]) assert.equal(r.requests.length, 0)
})

const rows = [{ conclusionCode: 'CONC_1', outcome: 'EXPECTED', carry: 'Y', why: 'seen on other runs', conditions: [{ subject: 'FILE_1', fieldExpression: 'status', operator: 'IN', checkValue: 'Held' }] }]

test('change propose previews without --yes, then sends CONCLUSION_ROWS with the reason as personWords and no run-triage mark', async () => {
  const args = ['change', 'propose', '--run', 'RS_1', '--rows', JSON.stringify(rows), '--reason', 'Same cause as the other runs']
  const preview = await go(args, { [PROPOSE]: () => ({ ok: true }) })
  assert.equal(preview.exitCode, 0, preview.stderr)
  const p = JSON.parse(preview.stdout)
  assert.equal(p.preview, true)
  assert.equal(p.proposed, false)
  assert.equal(preview.requests.length, 0)
  const sent = await go([...args, '--yes'], { [PROPOSE]: () => ({ ok: true, proposalId: 'P1', status: 'PLANNED' }) })
  assert.equal(sent.exitCode, 0, sent.stderr)
  assert.deepEqual(sent.requests[0]!.params, {
    kind: 'CONCLUSION_ROWS', target: { savedRunId: 'RS_1' }, after: { rows },
    personWords: 'Same cause as the other runs', reasonText: 'Same cause as the other runs',
  })
  assert.equal(JSON.parse(sent.stdout).proposalId, 'P1')
})

test('change propose refuses missing or non-list rows and a missing reason, sending nothing', async () => {
  const cases = [['--rows', '[]', '--reason', 'x'], ['--rows', '{"a":1}', '--reason', 'x'], ['--reason', 'x'], ['--rows', JSON.stringify(rows)]]
  for (const extra of cases) {
    const r = await go(['change', 'propose', '--run', 'RS_1', ...extra, '--yes'], { [PROPOSE]: () => ({ ok: true }) })
    assert.equal(r.exitCode, EXIT.usage, extra.join(' '))
    assert.equal(r.requests.length, 0)
  }
  const noRun = await go(['change', 'propose', '--rows', JSON.stringify(rows), '--reason', 'x', '--yes'], { [PROPOSE]: () => ({ ok: true }) })
  assert.equal(noRun.exitCode, EXIT.usage)
})

test('kb search sends the words, kind and limit; kb show sends the key', async () => {
  const s = await go(['kb', 'search', 'gift card refund', '--kind', 'join-key', '--limit', '5'], { [KB_SEARCH]: () => ({ ok: true, entries: [{ key: 'k1' }] }) })
  assert.equal(s.exitCode, 0, s.stderr)
  assert.deepEqual(s.requests[0]!.params, { words: 'gift card refund', kind: 'join-key', limit: 5 })
  assert.deepEqual(JSON.parse(s.stdout).entries, [{ key: 'k1' }])
  const bare = await go(['kb', 'search', 'refund'], { [KB_SEARCH]: () => ({ ok: true, entries: [] }) })
  assert.deepEqual(bare.requests[0]!.params, { words: 'refund' })
  const none = await go(['kb', 'search'], { [KB_SEARCH]: () => ({ ok: true }) })
  assert.equal(none.exitCode, EXIT.usage)
  const show = await go(['kb', 'show', 'join-key-orders'], { [KB_ENTRY]: () => ({ ok: true, entry: { key: 'join-key-orders', text: 'x' } }) })
  assert.equal(show.exitCode, 0, show.stderr)
  assert.deepEqual(show.requests[0]!.params, { key: 'join-key-orders' })
  assert.equal(JSON.parse(show.stdout).entry.key, 'join-key-orders')
  const noKey = await go(['kb', 'show'], { [KB_ENTRY]: () => ({ ok: true }) })
  assert.equal(noKey.exitCode, EXIT.usage)
})

test('conclusions history sends the savedRunId and limit', async () => {
  const r = await go(['conclusions', 'history', 'RS_1', '--limit', '3'], { [HISTORY]: () => ({ ok: true, versions: [{ versionId: 'V1' }] }) })
  assert.equal(r.exitCode, 0, r.stderr)
  assert.deepEqual(r.requests[0]!.params, { savedRunId: 'RS_1', limit: 3 })
  assert.deepEqual(JSON.parse(r.stdout).versions, [{ versionId: 'V1' }])
  const bare = await go(['conclusions', 'history', 'RS_1'], { [HISTORY]: () => ({ ok: true, versions: [] }) })
  assert.deepEqual(bare.requests[0]!.params, { savedRunId: 'RS_1' })
})

const usage = { role: 'RUN_TRIAGE', source: 'LOOPS', model: 'claude-sonnet-5-5', inputTokens: 1200, outputTokens: 300, costMicroUsd: 5400, runResultId: 'RR_1' }

test('usage record previews without --yes, then sends the params as given', async () => {
  const args = ['usage', 'record', '--params', JSON.stringify(usage)]
  const preview = await go(args, { [USAGE]: () => ({ ok: true }) })
  assert.equal(preview.exitCode, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).preview, true)
  assert.equal(preview.requests.length, 0)
  const sent = await go([...args, '--yes'], { [USAGE]: () => ({ ok: true, turnId: 'T1' }) })
  assert.deepEqual(sent.requests[0]!.params, usage)
  assert.equal(JSON.parse(sent.stdout).turnId, 'T1')
  const bad = await go(['usage', 'record', '--params', '[]', '--yes'], { [USAGE]: () => ({ ok: true }) })
  assert.equal(bad.exitCode, EXIT.usage)
})

test('cause add sends --outcome on its row', async () => {
  const r = await go(['cause', 'add', '--run', 'RS_1', '--code', 'CONC_9', '--words', 'w', '--outcome', 'HIDE'], { [PROPOSE]: () => ({ ok: true, proposalId: 'P1' }) })
  assert.equal(r.exitCode, 0, r.stderr)
  assert.equal(r.requests[0]!.params.after.rows[0].outcome, 'HIDE')
  const bad = await go(['cause', 'add', '--run', 'RS_1', '--code', 'CONC_9', '--words', 'w', '--outcome', 'DROP'], { [PROPOSE]: () => ({ ok: true }) })
  assert.equal(bad.exitCode, EXIT.usage)
  assert.equal(bad.requests.length, 0)
})

test('every new method is on the bundled list, writes marked; MCP classes are set', () => {
  const allowed = new Map(loadAllowedMethods().map((m) => [m.method, m]))
  for (const m of [FACTS, SORT, KB_SEARCH, KB_ENTRY, HISTORY, USAGE, PROPOSE]) assert.ok(allowed.has(m), m)
  for (const m of [KB_SEARCH, KB_ENTRY, HISTORY]) assert.equal(allowed.get(m)!.writes, false, m)
  for (const m of [FACTS, SORT, USAGE]) assert.equal(allowed.get(m)!.writes, true, m)
  const byName = (n: string) => COMMANDS.find((c) => c.name === n)!
  for (const n of ['kb search', 'kb show', 'conclusions history']) assert.deepEqual(annotationsFor(byName(n)), { readOnlyHint: true }, n)
  for (const n of ['triage facts', 'triage sort', 'change propose', 'usage record']) assert.deepEqual(annotationsFor(byName(n)), { readOnlyHint: false, destructiveHint: false }, n)
})

test('non-object items in --sorts or --rows are a usage error and send nothing', async () => {
  const a = await go(['triage', 'sort', 'RR_1', '--sorts', '[1]', '--claimed', '[]', '--yes'], { [SORT]: () => ({ ok: true }) })
  const b = await go(['change', 'propose', '--run', 'RS_1', '--rows', '[1]', '--reason', 'x', '--yes'], { [PROPOSE]: () => ({ ok: true }) })
  const c = await go(['change', 'propose', '--run', 'RS_1', '--rows', '[[]]', '--reason', 'x', '--yes'], { [PROPOSE]: () => ({ ok: true }) })
  for (const r of [a, b, c]) { assert.equal(r.exitCode, EXIT.usage); assert.equal(r.requests.length, 0) }
})

test('triage facts says it claims for 30 minutes; darpan api hides loop-only methods but call still reaches them', async () => {
  assert.match(COMMANDS.find((c) => c.name === 'triage facts')!.description, /claims the rows it returns for 30 minutes/)
  const r = await go(['api'])
  const listed = JSON.parse(r.stdout).methods.map((m: any) => m.method)
  assert.ok(!listed.includes(USAGE))
  assert.ok(listed.includes(SORT))
  assert.ok(loadAllowedMethods().some((m) => m.method === USAGE && m.loopOnly))
  const call = await go(['call', USAGE, '--params', JSON.stringify(usage), '--yes'], { [USAGE]: () => ({ ok: true, turnId: 'T1' }) })
  assert.equal(call.exitCode, 0, call.stderr)
})

test('triage facts --peek sends peek true; without it no peek is sent; the description says what each does', async () => {
  const peek = await go(['triage', 'facts', 'RR_1', '--max', '5', '--peek'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.equal(peek.exitCode, 0, peek.stderr)
  assert.deepEqual(peek.requests[0]!.params, { runResultId: 'RR_1', maxRows: 5, peek: true })
  const plain = await go(['triage', 'facts', 'RR_1'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.ok(!('peek' in plain.requests[0]!.params))
  const d = COMMANDS.find((c) => c.name === 'triage facts')!.description
  assert.match(d, /--peek nothing is claimed/)
  assert.match(d, /for 30 minutes/)
})

test('boolean flags are strict: --peek=true/false work, any other value is a usage error and sends nothing; --peek before the id keeps the id', async () => {
  const f = { [FACTS]: () => ({ ok: true, facts: {} }) }
  const off = await go(['triage', 'facts', 'RR_1', '--peek=false'], f)
  assert.equal(off.exitCode, 0, off.stderr)
  assert.ok(!('peek' in off.requests[0]!.params))
  const on = await go(['triage', 'facts', 'RR_1', '--peek=TRUE'], f)
  assert.deepEqual(on.requests[0]!.params, { runResultId: 'RR_1', peek: true })
  for (const bad of ['--peek=yes', '--peek=1', '--peek=on', '--peek=']) {
    const r = await go(['triage', 'facts', 'RR_1', bad], f)
    assert.equal(r.exitCode, EXIT.usage, bad)
    assert.equal(r.requests.length, 0, bad)
  }
  const first = await go(['triage', 'facts', '--peek', 'RR_1'], f)
  assert.deepEqual(first.requests[0]!.params, { runResultId: 'RR_1', peek: true })
})

test('a boolean flag followed by a boolean-looking word is a usage error and sends nothing', async () => {
  const apply = await go(['change', 'apply', 'P1', '--yes', 'false', '--plan', 'H1'], { [`${CHANGE}.apply#AuditChange`]: () => ({ ok: true }) })
  assert.equal(apply.exitCode, EXIT.usage)
  assert.equal(apply.requests.length, 0)
  const peek = await go(['triage', 'facts', '--peek', 'false', 'RR_1'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.equal(peek.exitCode, EXIT.usage)
  assert.equal(peek.requests.length, 0)
  const ok = await go(['triage', 'facts', '--peek', 'RR_1'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.deepEqual(ok.requests[0]!.params, { runResultId: 'RR_1', peek: true })
})

test('the boolean-flag refusal says how to pass a value', async () => {
  const r = await go(['triage', 'facts', '--peek', 'false', 'RR_1'], { [FACTS]: () => ({ ok: true, facts: {} }) })
  assert.match(r.stderr, /--peek takes no value; write --peek or --peek=false \(to pass a value, put it before the flag\)\./)
})

// ------------------------------------------------------------------------------------------- final review fix wave

test('F1: triage sort passes each sort\'s row through unchanged', async () => {
  const withRow = [{ recordKey: 'K1', sort: 'EXISTING_CAUSE', code: 'CONC_1', reason: 'matches', row: rows[0] },
    { recordKey: 'K2', sort: 'UNKNOWN', reason: 'not sure' }]
  const sent = await go(['triage', 'sort', 'RR_1', '--sorts', JSON.stringify(withRow), '--claimed', '["K1","K2"]', '--yes'],
    { [SORT]: () => ({ ok: true, stored: 2, released: 0, proposals: ['P1'], refused: [] }) })
  assert.equal(sent.exitCode, 0, sent.stderr)
  assert.deepEqual(sent.requests[0]!.params, { runResultId: 'RR_1', sorts: withRow, source: 'LOOPS', claimed: ['K1', 'K2'] })
  assert.deepEqual(JSON.parse(sent.stdout).proposals, ['P1'])
  const d = COMMANDS.find((c) => c.name === 'triage sort')!
  assert.match(d.description, /row/)
  assert.match(d.description, /only a loop's key/, 'residual 1: a row is a loop key\'s only')
  assert.match(d.description, /at most 3 a call/, 'residual 2: the per-call cap')
})

test('F1 / deferred help: change propose claims no run triage; its help shows carry "Y" and subject only inside conditions', () => {
  const c = COMMANDS.find((x) => x.name === 'change propose')!
  const text = `${c.summary} ${c.description} ${Object.values(c.input.properties).map((v: any) => v.description).join(' ')}`
  assert.doesNotMatch(text, /run triage/i)
  assert.doesNotMatch(text, /"carry":\s*false/)
  assert.match(text, /"carry":"Y"/)
  // subject appears only inside a condition object, never as a row key
  const example = JSON.parse(String((c.input.properties.rows as any).description).replace(/^[^[]*/, ''))
  for (const row of example) {
    assert.ok(!('subject' in row), 'no row-level subject')
    for (const cond of row.conditions ?? []) assert.ok('subject' in cond)
  }
})

test('M7: triage facts --keys sends recordKeys with --peek; without --peek it is a usage error and sends nothing', async () => {
  const f = { [FACTS]: () => ({ ok: true, facts: {} }) }
  const ok = await go(['triage', 'facts', 'RR_1', '--peek', '--keys', '["K1","K2"]'], f)
  assert.equal(ok.exitCode, 0, ok.stderr)
  assert.deepEqual(ok.requests[0]!.params, { runResultId: 'RR_1', peek: true, recordKeys: ['K1', 'K2'] })
  const bad = await go(['triage', 'facts', 'RR_1', '--keys', '["K1"]'], f)
  assert.equal(bad.exitCode, EXIT.usage)
  assert.equal(bad.requests.length, 0)
  const notList = await go(['triage', 'facts', 'RR_1', '--peek', '--keys', '{"a":1}'], f)
  assert.equal(notList.exitCode, EXIT.usage)
  assert.equal(notList.requests.length, 0)
})

test('M8: --help followed by a boolean-looking word is a usage error with usage JSON and exit 2', async () => {
  const r = await go(['--help', 'yes'])
  assert.equal(r.exitCode, EXIT.usage)
  const last = JSON.parse(r.stderr.split('\n').pop()!)
  assert.match(last.error, /--help takes no value/)
  assert.equal(r.requests.length, 0)
})
