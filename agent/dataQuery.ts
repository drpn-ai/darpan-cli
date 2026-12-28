// DAR-BE-570: the `darpan data query` flags turned into the read run#TenantQuery takes (moqui-jexl's ReadSpec, the one the
// Insight page sends). No network: commands.ts looks up what a read needs and sends it.
import { positiveInt, usageError } from './rpc.ts'

type Row = Record<string, unknown>

export const REPORT_PARTS = ['run', 'statements', 'findings']
const OPERATORS = ['equals', 'not-equals', 'less', 'greater', 'less-equals', 'greater-equals', 'in', 'not-in', 'between', 'like', 'not-like', 'is-null', 'is-not-null']
const MEASURES = ['count', 'sum', 'min', 'max', 'avg']
const READ_FLAGS = ['from', 'fields', 'where', 'groupBy', 'measures', 'orderBy', 'lastDays']

/** What --script takes, told the same way by the help and the guide (moqui-jexl's grammar). Run on its engine as written. */
export const SCRIPT_HELP = 'The script is JEXL. The rows are in input.rows (a list of maps); start a list with [...] and add to it with fn:push. ' +
  'It returns a list, or a map of summary, files ({name, columns, rows}) and data. Example, after --fields id,total: ' +
  "var out = [...]; for (var r : input.rows) { fn:push(out, [r.id, r.total]); } { 'summary': size(out) + ' rows', 'files': [ { 'name': 'totals.csv', 'columns': ['id', 'total'], 'rows': out } ] }"

const FROM_NEXT = 'run `darpan data` and pass back one of its from values: kept:<id>, run:<id>, findings:<id> or report:<id>/<run|statements|findings>'

export function parseFrom(raw: string): Row {
  const [, kind, id, part] = /^(kept|run|findings|report):([^/\s]+)(?:\/(\w+))?$/.exec(raw) ?? []
  if (id && kind === 'report' && part && REPORT_PARTS.includes(part)) return { source: 'auditReport', auditId: id, part }
  if (id && !part) {
    if (kind === 'kept') return { source: 'dataset', datasetId: id }
    if (kind === 'run') return { source: 'runResult', savedRunId: id }
    if (kind === 'findings') return { source: 'auditFindings', auditId: id }
  }
  throw usageError(`"${raw}" does not name data.`, FROM_NEXT)
}

function list(raw: string, flag: string): string[] {
  const items = raw.split(',').map((v) => v.trim())
  if (items.some((v) => !v)) throw usageError(`${flag} has an empty item in "${raw}".`, 'write the items with one comma between each and none at the ends')
  return items
}

/** A value typed with quotes would be compared with them, and match nothing. */
const quoted = (value: string): boolean => /^(["'])[\s\S]*\1$/.test(value)

/** "<field> <operator> [value]" joined by ";", laid out as `cause add --when`. More than one is an AND. */
export function parseWhere(raw: string): Row {
  const conditions = raw.split(';').map((part) => part.trim()).filter(Boolean).map((part): Row => {
    const [, field, op, value] = /^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(part) ?? []
    const unreadable = (why: string) => usageError(`Cannot read the condition "${part}": ${why}.`,
      'write each as "<field> <operator> [value]" joined by ";"; a value holding ";" cannot go in --where, so use --read')
    if (!field || !op || !OPERATORS.includes(op)) throw unreadable(`the operator is one of ${OPERATORS.join(', ')}`)
    if (op === 'is-null' || op === 'is-not-null') {
      if (value !== undefined) throw unreadable(`${op} takes no value`)
      return { field, op }
    }
    if (value === undefined) throw unreadable(`${op} needs a value`)
    const many = op === 'in' || op === 'not-in' || op === 'between'
    const values = many && !quoted(value) ? list(value, '--where') : [value]
    if (values.some(quoted)) {
      throw usageError(`Write the value in "${part}" without quotes; they would be compared as part of it.`, 'drop the quotes, or use --read for a value that really has them')
    }
    if (!many) return { field, op, value }
    if (op === 'between' && values.length !== 2) throw unreadable('between takes two values split by a comma')
    return { field, op, value: values }
  })
  if (!conditions.length) throw usageError('--where is empty.', 'give at least one "<field> <operator> [value]", or leave --where out')
  return conditions.length === 1 ? conditions[0]! : { and: conditions }
}

export function parseMeasures(raw: string): Row[] {
  return list(raw, '--measures').map((part) => {
    const [, fn, field, as] = /^([a-z]+)(?::([^=:]+))?(?:=(.+))?$/.exec(part) ?? []
    if (!fn || !MEASURES.includes(fn) || (fn !== 'count' && !field)) {
      throw usageError(`Cannot read the measure "${part}".`, 'write each as count, or sum:, min:, max: or avg: with a field, and =name to name it')
    }
    if (fn === 'count' && field) {
      throw usageError(`count takes no field, because it counts every row, so "${part}" would be misnamed.`, `to count the rows that have a value, use --measures count --where "${field} is-not-null"`)
    }
    return { fn, ...(field ? { field } : {}), as: as ?? (field ? `${fn}_${field}` : fn) }
  })
}

/** The read the flags describe. windowField is a kept copy's own date; findings always count on firstFoundDate, and any
 *  other source is sent `date` for the server to refuse in its own words. */
export function buildRead(args: Record<string, unknown>, windowField?: string): Row {
  // parseArgs keys flags in camel case; a direct caller may use the flag's own spelling.
  const given = Object.fromEntries(Object.entries(args).map(([k, v]) => [k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), v]))
  if (given.read !== undefined) {
    if (READ_FLAGS.some((key) => given[key] !== undefined)) throw usageError('--read is the whole read; give no other read flag with it.', 'keep only --limit and --script or --script-file beside --read')
    if (given.read === null || typeof given.read !== 'object' || Array.isArray(given.read)) throw usageError('--read must be a JSON object.', `example: --read '{"inputs":[...]}'`)
    return given.read as Row
  }
  const flag = (key: string): string | undefined => {
    const value = given[key]
    if (value === undefined) return undefined
    const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
    if (value === true || !String(value).trim()) throw usageError(`--${name} needs a value.`, 'run `darpan data query --help`')
    return String(value)
  }
  const from = flag('from')
  if (from === undefined) throw usageError('data query needs --from, or --read.', FROM_NEXT)
  const source = parseFrom(from)
  const [fields, where, groupBy, measures, orderBy] = ['fields', 'where', 'groupBy', 'measures', 'orderBy'].map(flag)
  if (fields !== undefined && (groupBy !== undefined || measures !== undefined)) {
    throw usageError('--fields lists rows and --group-by with --measures totals them; give one or the other.', 'drop --fields, or drop --group-by and --measures')
  }
  if (groupBy !== undefined && measures === undefined) throw usageError('--group-by needs --measures.', 'add --measures count, or a total such as sum:<field>')
  if (fields === undefined && measures === undefined) throw usageError('data query needs --fields, or --measures.', `run \`darpan data ${from}\` for the field names`)
  const lastDays = positiveInt({ 'last-days': given.lastDays }, 'last-days')
  const input: Row = { name: 'rows', ...source }
  if (fields !== undefined) input.fields = list(fields, '--fields')
  if (where !== undefined) input.where = parseWhere(where)
  if (lastDays !== undefined) input.window = { field: source.source === 'auditFindings' ? 'firstFoundDate' : (windowField ?? 'date'), lastDays }
  if (groupBy !== undefined) input.groupBy = list(groupBy, '--group-by')
  if (measures !== undefined) input.measures = parseMeasures(measures)
  if (orderBy !== undefined) input.orderBy = list(orderBy, '--order-by')
  if (measures !== undefined) {
    const sortable = [...((input.groupBy as string[] | undefined) ?? []), ...(input.measures as Row[]).map((m) => String(m.as))]
    const other = ((input.orderBy as string[] | undefined) ?? []).find((o) => !sortable.includes(o.replace(/^-/, '')))
    if (other !== undefined) throw usageError(`A grouped read sorts by ${sortable.join(', ')}, not "${other}".`, 'give --order-by one of those, with - in front for largest first')
  }
  return { inputs: [input] }
}
