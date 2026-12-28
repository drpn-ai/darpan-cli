// DAR-BE-570: darpan data lists what can be read, darpan data query reads it.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { buildCtx, run } from '../main.ts'
import { saveConfig } from '../config.ts'
import { COMMANDS, loadAllowedMethods } from '../commands.ts'
import { buildRead, parseFrom, parseMeasures, parseWhere } from '../dataQuery.ts'
import { GUIDE } from '../guide.ts'
import { annotationsFor, inputSchemaFor, runMcp } from '../mcp.ts'
import { CliError, EXIT } from '../rpc.ts'
import { fakeBackend, http } from './fakeBackend.ts'

const RUN = 'facade.TenantScriptFacadeServices.run#TenantQuery'
const CATALOG = 'facade.TenantScriptFacadeServices.get#TenantQueryCatalog'
const FIELDS = 'facade.TenantScriptFacadeServices.get#TenantQuerySourceFields'

const answer = { ok: true, summary: null, files: [{ name: 'rows', columns: ['id'], rowCount: 1, rows: [['A1']], truncated: false }], data: null, nothing: false, invalid: null, notes: [], logs: [], readText: 'Reads dataset DS1, 1 field', error: null, readCounts: { rows: 1 }, units: 4, elapsedMs: 9 }

const catalog = {
  ok: true,
  datasets: [
    { datasetId: 'DS1', system: 'Shopify', idField: 'id', windowField: 'createdAt', recordCount: 40, fields: ['createdAt', 'id'], wholeRecords: false },
    { datasetId: 'DS2', system: 'NetSuite', idField: 'id', windowField: null, recordCount: 3, fields: null, wholeRecords: true },
  ],
  savedRuns: [{ savedRunId: 'RS_1', runName: 'Orders', fields: ['bucket', 'key'], note: "plus each record's own data fields, flat" }],
  audits: [{ auditId: '100510', auditCode: 'acme', auditName: 'Acme morning', fields: ['recordKey', 'headline'], reportFields: { run: ['auditId'], statements: ['statementId'], findings: ['findingId'] } }],
}

function configDir() {
  const dir = mkdtempSync(join(tmpdir(), 'darpan-cli-data-'))
  saveConfig(dir, { current: 'prod', instances: { prod: { url: 'https://api.test', token: 'KEY123', tenant: 'ACME' } } })
  return dir
}

async function go(argv: string[], handlers: Record<string, any> = {}) {
  const backend = fakeBackend(handlers)
  const out = await run(argv, { env: { DARPAN_CONFIG_DIR: configDir() }, fetchImpl: backend.fetchImpl, openUrl: () => {}, sleep: async () => {} })
  return { ...out, ...backend }
}
const error = (stderr: string) => JSON.parse(stderr.split('\n').pop()!)
const readSent = (r: { requests: { method: string; params: any }[] }) => JSON.parse(r.requests.find((q) => q.method === RUN)!.params.readSpecJson)
const ran = (result: unknown = answer) => ({ [RUN]: () => ({ ok: true, result }) })

test('flags become the same read the page sends', () => {
  assert.deepEqual(buildRead({ from: 'findings:100510', fields: 'recordKey,headline', where: 'state in OPEN,NEW; sku is-not-null', 'last-days': '7', 'order-by': '-firstFoundDate' }), {
    inputs: [{ name: 'rows', source: 'auditFindings', auditId: '100510', fields: ['recordKey', 'headline'],
      where: { and: [{ field: 'state', op: 'in', value: ['OPEN', 'NEW'] }, { field: 'sku', op: 'is-not-null' }] },
      window: { field: 'firstFoundDate', lastDays: 7 }, orderBy: ['-firstFoundDate'] }],
  })
})

test('the argument names a command gets (camel case) build the same read', () => {
  assert.deepEqual(buildRead({ from: 'run:RS_1', groupBy: 'bucket', measures: 'count', lastDays: 3, orderBy: '-count' }), {
    inputs: [{ name: 'rows', source: 'runResult', savedRunId: 'RS_1', groupBy: ['bucket'], measures: [{ fn: 'count', as: 'count' }], window: { field: 'date', lastDays: 3 }, orderBy: ['-count'] }],
  })
})

test('--from names each kind of source', () => {
  assert.deepEqual(parseFrom('kept:DS1'), { source: 'dataset', datasetId: 'DS1' })
  assert.deepEqual(parseFrom('run:RS_1'), { source: 'runResult', savedRunId: 'RS_1' })
  assert.deepEqual(parseFrom('findings:100510'), { source: 'auditFindings', auditId: '100510' })
  assert.deepEqual(parseFrom('report:100510/statements'), { source: 'auditReport', auditId: '100510', part: 'statements' })
  for (const bad of ['DS1', 'kept:', 'orders:1', 'report:100510', 'report:100510/all']) {
    assert.throws(() => parseFrom(bad), (e: CliError) => e.exitCode === EXIT.usage && /darpan data/.test(e.next ?? ''), bad)
  }
})

test('--where reads each operator shape and refuses what the server would', () => {
  assert.deepEqual(parseWhere('total between 1,5'), { field: 'total', op: 'between', value: ['1', '5'] })
  assert.deepEqual(parseWhere('name like %a, b%'), { field: 'name', op: 'like', value: '%a, b%' })
  assert.deepEqual(parseWhere('a not-in x; b is-null'), { and: [{ field: 'a', op: 'not-in', value: ['x'] }, { field: 'b', op: 'is-null' }] })
  for (const bad of ['a = 1', 'a equals', 'a is-null x', 'total between 1', ';', 'note equals a;b']) {
    assert.throws(() => parseWhere(bad), (e: CliError) => e.exitCode === EXIT.usage, bad)
  }
})

test('measures name themselves', () => {
  assert.deepEqual(parseMeasures('count, sum:qty, max:total=biggest'), [{ fn: 'count', as: 'count' }, { fn: 'sum', field: 'qty', as: 'sum_qty' }, { fn: 'max', field: 'total', as: 'biggest' }])
  for (const bad of ['total', 'sum', 'median:qty']) assert.throws(() => parseMeasures(bad), (e: CliError) => e.exitCode === EXIT.usage, bad)
})

test('data query needs no --yes and asks for 200 rows', async () => {
  const r = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran())
  assert.equal(r.exitCode, 0, r.stderr)
  assert.equal(r.requests.length, 1, 'no catalog call without --last-days')
  assert.equal(r.requests[0]!.params.maxRows, 200)
  assert.equal('scriptBody' in r.requests[0]!.params, false)
  assert.deepEqual(readSent(r), { inputs: [{ name: 'rows', source: 'dataset', datasetId: 'DS1', fields: ['id'] }] })
  assert.deepEqual(JSON.parse(r.stdout), { files: answer.files, readText: answer.readText })
  assert.equal(r.stderr, '')
})

test('--last-days on a kept copy counts on the dataset\'s own date', async () => {
  for (const [from, field] of [['kept:DS1', 'createdAt'], ['kept:DS2', 'date'], ['kept:GONE', 'date']]) {
    const r = await go(['data', 'query', '--from', from!, '--fields', 'id', '--last-days', '7'], { ...ran(), [CATALOG]: () => catalog })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.deepEqual(r.requests.map((q) => q.method), [CATALOG, RUN])
    assert.deepEqual(readSent(r).inputs[0].window, { field, lastDays: 7 })
  }
})

test('--limit goes up to 2000, and past it nothing is sent', async () => {
  const most = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id', '--limit', '2000'], ran())
  assert.equal(most.requests[0]!.params.maxRows, 2000)
  const over = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id', '--last-days', '7', '--limit', '2001'], ran())
  assert.equal(over.exitCode, EXIT.usage)
  assert.equal(over.requests.length, 0)
})

test('--read stands in for the read flags, and --script goes as scriptBody', async () => {
  const read = { inputs: [{ name: 'orders', source: 'dataset', datasetId: 'DS1', fields: ['id'] }] }
  const r = await go(['data', 'query', '--read', JSON.stringify(read), '--script', 'input.orders', '--limit', '5'], ran())
  assert.equal(r.exitCode, 0, r.stderr)
  assert.equal(r.requests[0]!.params.readSpecJson, JSON.stringify(read))
  assert.equal(r.requests[0]!.params.scriptBody, 'input.orders')
  assert.equal(r.requests[0]!.params.maxRows, 5)
})

test('a read that cannot be built exits 2 with no request', async () => {
  for (const argv of [['--read', '{"inputs":[]}', '--from', 'kept:DS1'], ['--read', '{"inputs":[]}', '--last-days', '7'], ['--read', '[1]'], [],
    ['--from', 'kept:DS1'], ['--from', 'kept:DS1', '--fields'], ['--from', 'kept:DS1', '--fields', 'id', '--script']]) {
    const r = await go(['data', 'query', ...argv], {})
    assert.equal(r.exitCode, EXIT.usage, argv.join(' '))
    assert.equal(r.requests.length, 0)
  }
  const semicolon = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id', '--where', 'note equals a;b'], {})
  assert.equal(semicolon.exitCode, EXIT.usage)
  assert.match(error(semicolon.stderr).next, /--read/)
  assert.equal(semicolon.requests.length, 0)
})

for (const [kind, exit] of [['BUSY', EXIT.throttled], ['THROTTLED', EXIT.throttled], ['REFUSED', EXIT.failed], ['NOT_RECORDED', EXIT.failed], ['SCRIPT_ERROR', EXIT.failed]] as const) {
  test(`${kind} exits ${exit} with Darpan's own words`, async () => {
    const r = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], { [RUN]: () => ({ ok: true, result: { ok: false, files: [], error: { kind, message: 'Because.', retryAfterSeconds: 600 } } }) })
    assert.equal(r.exitCode, exit)
    assert.match(r.stderr, /Because\./)
    assert.equal(r.stdout, '')
    assert.equal(error(r.stderr).code, kind)
    if (exit === EXIT.throttled) assert.equal(error(r.stderr).next, 'retry in 600 seconds')
  })
}

test('a busy server with no time given says 30 seconds; a refusal keeps its code and field', async () => {
  const busy = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ok: false, files: [], error: { kind: 'BUSY', message: 'Busy.' } }))
  assert.equal(error(busy.stderr).retryAfterSeconds, 30)
  const refused = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'x'], ran({ ok: false, files: [], error: { kind: 'REFUSED', code: 'NOT_KEPT', field: 'x', message: 'x is not kept.' } }))
  assert.equal(error(refused.stderr).code, 'NOT_KEPT')
  assert.equal(error(refused.stderr).field, 'x')
})

test('too much data or too long a run says to keep fewer fields', async () => {
  for (const kind of ['MEMORY', 'TIME', 'UNITS']) {
    const r = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ok: false, files: [], error: { kind, message: 'Too big.' } }))
    assert.match(error(r.stderr).next, /fewer --fields/, kind)
  }
})

test('an answer Darpan calls invalid is a failure, though ok', async () => {
  const r = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ...answer, invalid: 'Cell rows.id has a value longer than allowed.' }))
  assert.equal(r.exitCode, EXIT.failed)
  assert.equal(r.stdout, '')
  assert.match(error(r.stderr).error, /longer than allowed/)
})

test('notes are in the output and on stderr, and a cut file says how to see more', async () => {
  const files = [{ name: 'rows', columns: ['id'], rowCount: 900, rows: [['A1']], truncated: true }]
  const r = await go(['data', 'query', '--from', 'kept:DS2', '--fields', 'skew'], ran({ ...answer, files, notes: ['No record has `skew`.'] }))
  assert.equal(r.exitCode, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).notes[0], 'No record has `skew`.')
  assert.match(r.stderr, /No record has `skew`\./)
  assert.match(r.stderr, /1 of 900 rows.*--limit/)
})

test('data lists every source with the from to pass back', async () => {
  const r = await go(['data'], { [CATALOG]: () => catalog })
  assert.equal(r.exitCode, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out.sources.map((s: any) => s.from), ['kept:DS1', 'kept:DS2', 'run:RS_1', 'findings:100510', 'report:100510/run', 'report:100510/statements', 'report:100510/findings'])
  const by = Object.fromEntries(out.sources.map((s: any) => [s.from, s]))
  assert.deepEqual(by['kept:DS1'].fields, ['createdAt', 'id'])
  assert.equal(by['run:RS_1'].name, 'Orders')
  for (const from of ['kept:DS2', 'run:RS_1']) {
    assert.equal(by[from].fields, null)
    assert.ok(by[from].next.includes(`darpan data ${from}`))
  }
  assert.deepEqual(by['report:100510/findings'].fields, ['findingId'])
  assert.match(out.next, /darpan data query --from/)
})

test('data <from> answers known fields from the catalog and asks Darpan for the rest', async () => {
  const known = await go(['data', 'kept:DS1'], { [CATALOG]: () => catalog })
  assert.deepEqual(JSON.parse(known.stdout).fields, ['createdAt', 'id'])
  assert.deepEqual(known.requests.map((q) => q.method), [CATALOG])
  for (const [from, params] of [['kept:DS2', { source: 'dataset', sourceId: 'DS2' }], ['run:RS_1', { source: 'runResult', sourceId: 'RS_1' }]] as const) {
    const r = await go(['data', from], { [CATALOG]: () => catalog, [FIELDS]: () => ({ ok: true, fields: ['id', 'total'], recordsRead: 200 }) })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.deepEqual(r.requests[1]!.params, params)
    assert.deepEqual(JSON.parse(r.stdout).fields, ['id', 'total'])
    assert.equal(JSON.parse(r.stdout).recordsRead, 200)
  }
  const unknown = await go(['data', 'kept:GONE'], { [CATALOG]: () => catalog })
  assert.equal(unknown.exitCode, EXIT.usage)
  assert.match(error(unknown.stderr).next, /darpan data/)
})

test('an instance without the method is named as older', async () => {
  const r = await go(['data', 'kept:DS2'], { [CATALOG]: () => catalog, [FIELDS]: () => http(403, `${FIELDS} is not available to the Darpan CLI`) })
  assert.notEqual(r.exitCode, 0)
  assert.match(r.stderr, /too old for one-off runs/)
})

/** The answer of a server from before one-offs: no notes, and nothing about how much was cut, since maxRows was not read. */
const oldAnswer = (files: unknown[], data: unknown = null) => ({ ok: true, summary: '', files, data, nothing: false, invalid: null, readCounts: { rows: 900 }, units: 4, elapsedMs: 9, logs: [], error: null, readText: 'Reads dataset DS1, 1 field' })
const TOO_OLD = 'This Darpan server is too old for one-off runs.'
const query = ['data', 'query', '--from', 'kept:DS1', '--fields', 'id']

test('a server from before one-offs that wants a script is named as too old', async () => {
  const r = await go(query, { [RUN]: () => ({ ok: false, errors: ['Write a script, or choose a saved insight.'] }) })
  assert.equal(r.exitCode, EXIT.failed)
  assert.equal(r.stdout, '')
  assert.equal(error(r.stderr).error, TOO_OLD)
  assert.match(error(r.stderr).next, /updated/)
})

test('a server from before one-offs that sends every row has them cut here, and is named as too old', async () => {
  const rows = Array.from({ length: 900 }, (_, n) => [`A${n}`])
  const old = ran(oldAnswer([{ name: 'rows', columns: ['id'], rowCount: 900, rows }, { name: 'few', columns: ['id'], rowCount: 2, rows: rows.slice(0, 2) }], rows.map(([id]) => id)))
  for (const [flags, most] of [[[], 200], [['--limit', '3'], 3]] as const) {
    const r = await go([...query, '--script', 'input.rows', ...flags], old)
    assert.equal(r.exitCode, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.deepEqual(out.files.map((f: any) => [f.rows.length, f.rowCount, f.truncated]), [[most, 900, true], [2, 2, undefined]])
    assert.deepEqual([out.data.length, out.dataCount, out.dataTruncated], [most, 900, true])
    assert.equal(out.notes[0], TOO_OLD)
    assert.match(out.notes[1], new RegExp(`rows: ${most} of 900 rows.*--limit`))
    assert.equal(out.notes.length, 3)
    assert.ok(r.stderr.includes(TOO_OLD))
  }
})

test('no server prints more rows than --limit asked, and one that kept to it is not called old', async () => {
  const more = JSON.parse((await go([...query, '--limit', '1'], ran({ ...answer, files: [{ name: 'rows', columns: ['id'], rowCount: 5, rows: [['A1'], ['A2']], truncated: false }], data: ['a', 'b'] }))).stdout)
  assert.deepEqual([more.files[0].rows, more.files[0].rowCount, more.files[0].truncated], [[['A1']], 5, true])
  assert.deepEqual([more.data, more.dataCount, more.dataTruncated], [['a'], 2, true])
  assert.equal(more.notes.length, 2)
  // cut by the server: its own counts stand
  const cut = JSON.parse((await go([...query, '--limit', '1'], ran({ ...answer, files: [{ name: 'rows', columns: ['id'], rowCount: 900, rows: [['A1']], truncated: true }], data: ['a'], dataCount: 7, dataTruncated: true }))).stdout)
  assert.deepEqual([cut.files[0].rowCount, cut.dataCount, cut.notes.length], [900, 7, 2])
  // a script's own object is not a list of rows
  assert.deepEqual(JSON.parse((await go([...query, '--script', '{"total": 3}'], ran({ ...answer, files: [], data: { total: 3 } }))).stdout).data, { total: 3 })
})

test('both are read-only MCP tools, their methods are allowlisted, and data query works over MCP', async () => {
  for (const name of ['data', 'data query']) assert.deepEqual(annotationsFor(COMMANDS.find((c) => c.name === name)!), { readOnlyHint: true })
  for (const method of [CATALOG, FIELDS, RUN]) assert.ok(loadAllowedMethods().some((m) => m.method === method), method)
  const backend = fakeBackend({ ...ran(), [CATALOG]: () => catalog })
  const env = { DARPAN_CONFIG_DIR: configDir() }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let out = ''
  stdout.on('data', (chunk) => { out += chunk })
  const served = runMcp(stdin, stdout, (command, tenant) => buildCtx(command, { env, fetchImpl: backend.fetchImpl }, { tenant }).ctx)
  stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'darpan_data_query', arguments: { from: 'kept:DS1', fields: 'id', lastDays: 2, limit: 3 } } })}\n`)
  await served
  assert.equal(JSON.parse(out).result.isError, false, out)
  assert.equal(backend.requests.at(-1)!.params.maxRows, 3)
})

test('data and data query refuse what they would have ignored, and send nothing', async () => {
  const base = ['data', 'query', '--from', 'kept:DS1', '--fields', 'id']
  for (const [argv, said, next] of [
    [[...base, '--wher', 'state equals OPEN'], /--wher\b/, /--where/],
    [[...base, '--group', 'state'], /--group\b/, /--group-by/],
    [[...base, '--where', 'a is-null', '--where', 'b is-null'], /--where is given twice/, /once/],
    [[...base, '--where=a is-null', '--where=b is-null'], /--where is given twice/, /once/],
    [['data', 'query', '--from', 'kept:DS1', '--fields', 'id,', 'name'], /"name"/, /quote/],
    [[...base, '--offset', '10'], /--offset\b/, /--help/],
    [[...base, '--tenant'], /--tenant needs a value/, /tenant/],
    [['data', 'kept:DS1', 'extra'], /"extra"/, /--help/],
    [['data', '--fields', 'id'], /--fields\b/, /data query/],
  ] as const) {
    const r = await go([...argv], {})
    assert.equal(r.exitCode, EXIT.usage, argv.join(' '))
    assert.match(error(r.stderr).error, said, argv.join(' '))
    assert.match(error(r.stderr).next, next, argv.join(' '))
    assert.equal(r.requests.length, 0)
  }
  const other = await go([...base, '--tenant', 'GLBX'], ran())
  assert.equal(other.exitCode, 0, other.stderr)
  assert.equal(other.requests[0]!.headers['X-Darpan-Tenant'], 'GLBX')
})

test('data takes --from as well as the bare word, not both', async () => {
  const flag = await go(['data', '--from', 'kept:DS1'], { [CATALOG]: () => catalog })
  assert.equal(flag.exitCode, 0, flag.stderr)
  assert.deepEqual(JSON.parse(flag.stdout).fields, ['createdAt', 'id'])
  for (const argv of [['data', 'kept:DS1', '--from', 'kept:DS2'], ['data', '--from=kept:DS2', 'kept:DS1']]) {
    const both = await go(argv, {})
    assert.equal(both.exitCode, EXIT.usage, argv.join(' '))
    assert.match(error(both.stderr).error, /--from is given twice/)
    assert.equal(both.requests.length, 0)
  }
})

test('flags that would answer a wrong or partial number are refused with one sentence', () => {
  const read = (flags: Record<string, unknown>) => () => buildRead({ from: 'kept:DS1', ...flags })
  const refused = (flags: Record<string, unknown>, said: RegExp) => assert.throws(read(flags), (e: CliError) => e.exitCode === EXIT.usage && said.test(`${e.message} ${e.next}`), JSON.stringify(flags))
  refused({ fields: 'id', measures: 'count' }, /one or the other/)
  refused({ fields: 'id', groupBy: 'sku' }, /one or the other/)
  refused({ groupBy: 'sku' }, /--measures/)
  refused({ measures: 'count:sku' }, /counts every row.*sku is-not-null/)
  for (const where of ['state equals "OPEN"', "state equals 'OPEN'", 'state in "OPEN",NEW', 'state in "OPEN,NEW"', "name like '%a%'"]) refused({ fields: 'id', where }, /without quotes.*--read/)
  for (const flags of [{ fields: ',' }, { fields: 'id,,sku' }, { fields: 'id,' }, { measures: ',' }, { measures: 'count', groupBy: 'a,,b' }, { fields: 'id', orderBy: ',' }, { fields: 'id', where: 'q in 1,,5' }, { fields: 'id', where: 'q between 1,' }]) refused(flags, /empty/)
  refused({ groupBy: 'sku', measures: 'sum:qty', orderBy: '-qty' }, /sorts by.*sku, sum_qty/)
  assert.deepEqual(parseWhere("note equals it's"), { field: 'note', op: 'equals', value: "it's" })
  assert.doesNotThrow(read({ groupBy: 'sku', measures: 'sum:qty=total', orderBy: '-total,sku' }))
  assert.doesNotThrow(read({ fields: 'id', orderBy: '-createdAt' }))
})

test('an empty or cut answer says so in the JSON, not only on stderr', async () => {
  const nothing = JSON.parse((await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ...answer, files: [], nothing: true }))).stdout)
  assert.equal(nothing.nothing, true)
  assert.match(nothing.notes[0], /returned nothing/)
  const files = [{ name: 'rows', columns: ['id'], rowCount: 900, rows: [['A1']], truncated: true }]
  const cut = JSON.parse((await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ...answer, files, notes: ['A note.'] }))).stdout)
  assert.equal(cut.notes[0], 'A note.')
  assert.match(cut.notes[1], /1 of 900 rows.*--limit/)
  const list = JSON.parse((await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id'], ran({ ...answer, files: [], data: ['a'], dataCount: 7, dataTruncated: true }))).stdout)
  assert.equal(list.dataTruncated, true)
  assert.equal(list.dataCount, 7)
  assert.match(list.notes[0], /1 of 7 items/)
})

test('--script-file is read on the command line and hidden from MCP', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'darpan-script-')), 's.jexl')
  writeFileSync(file, 'input.rows')
  const r = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id', '--script-file', file], ran())
  assert.equal(r.exitCode, 0, r.stderr)
  assert.equal(r.requests[0]!.params.scriptBody, 'input.rows')
  const command = COMMANDS.find((c) => c.name === 'data query')!
  assert.equal('scriptFile' in inputSchemaFor(command).properties, false)
  for (const [argv, said] of [[['--script-file', file, '--script', 'input.rows'], /not both/], [['--script-file'], /--script-file needs/], [['--script-file', `${file}.gone`], /--script-file: cannot read/]] as const) {
    const bad = await go(['data', 'query', '--from', 'kept:DS1', '--fields', 'id', ...argv], {})
    assert.equal(bad.exitCode, EXIT.usage)
    assert.match(error(bad.stderr).error, said)
    assert.equal(bad.requests.length, 0)
  }
})

test('two kept copies of one system have names that tell them apart', async () => {
  const two = { ...catalog, datasets: [{ datasetId: 'D1', system: 'Shopify', idField: 'id', fields: ['id'] }, { datasetId: 'D2', system: 'Shopify', idField: 'orderName', fields: ['id'] }] }
  const names = JSON.parse((await go(['data'], { [CATALOG]: () => two })).stdout).sources.slice(0, 2).map((s: any) => s.name)
  assert.deepEqual(names, ['Shopify, keyed by id (D1)', 'Shopify, keyed by orderName (D2)'])
})

test('the help says what the server does: script grammar, sorting, like, edit access', () => {
  const command = COMMANDS.find((c) => c.name === 'data query')!
  const props = command.input.properties as Record<string, { description?: string }>
  for (const text of [command.description, GUIDE]) {
    assert.match(text, /JEXL/)
    assert.match(text, /input\.rows/)
    assert.match(text, /fn:push/)
  }
  assert.match(props.where!.description!, /without quotes/)
  assert.match(props.where!.description!, /like needs % and is case-sensitive/)
  assert.match(props.orderBy!.description!, /group-by fields and.*measures/)
  assert.match(COMMANDS.find((c) => c.name === 'data')!.description, /edit access/)
  assert.match(GUIDE, /field names.*edit access/)
})

test('the guide says when to use data query and when query run', () => {
  assert.match(GUIDE, /data query: .*Darpan already holds/)
  assert.match(GUIDE, /query run: .*client system/)
  assert.match(GUIDE, /18 fields/)
})
