// The command table. `darpan <name> [flags]` and, from Task 12, an MCP tool per entry: both pass the same
// `args` object. CLI flags map to args by the `input` schema's property names (kebab-case flags -> camelCase).
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { hostname } from 'node:os'
import { currentInstance, dropToken, saveConfig, type Config } from './config.ts'
import { CliError, EXIT, LOGIN_HINT, createSession, positiveInt, stripControl, usageError, type FetchLike, type Session } from './rpc.ts'
import { REPORT_PARTS, SCRIPT_HELP, buildRead, parseFrom } from './dataQuery.ts'
import { PERIOD_RE, buildFindingsQuery, listFindings, monthExportQuery } from './gql.ts'

export interface JsonSchemaObject {
  type: 'object'
  properties: Record<string, { type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'; description?: string; default?: unknown }>
  required?: string[]
}

export interface Ctx {
  session: Session
  /** The tenant this call runs in: --tenant / the MCP tenant argument, else the saved choice; undefined when none. */
  tenant?: string
  config: Config
  dir: string
  env: Record<string, string | undefined>
  fetchImpl?: FetchLike
  openUrl(url: string): void
  /** One line of human progress; goes to stderr, never to the JSON result. */
  log?(line: string): void
  /** Injectable pause for the sign-in poll. */
  sleep?(ms: number): Promise<void>
  /** Reads standard input for a `-` flag value. */
  stdin?(): string
}

export interface Command {
  name: string
  summary: string
  description: string
  input: JsonSchemaObject
  /** 'required': a tenant must be chosen (darpan tenant use, or --tenant). 'optional': --tenant (and the MCP tenant
   *  argument) is honoured for the call, but none is needed. */
  tenant: 'none' | 'optional' | 'required'
  /** Names of `input` properties filled from positional words after the command name, in order. */
  positional?: string[]
  /** Input properties that name a local file path. The CLI accepts them; the MCP surface (Task 12) must omit them and expose only the inline forms. */
  cliOnly?: string[]
  /** DAR-BE-570: the CLI refuses an unknown or repeated flag and a leftover word, instead of dropping it. */
  strict?: boolean
  /** false: runs without a stored sign-in key (login, api). */
  auth?: boolean
  run(ctx: Ctx, args: Record<string, unknown>): Promise<unknown>
}

export interface AllowedMethod {
  method: string
  description: string
  /** DAR-CLI-008: the method can change something; `call` sends it only with --yes. */
  writes: boolean
  /** DAR-CLI-008: the method's parameters from the contract. */
  inputs?: { name: string; required: boolean }[]
  /** DAR-BE-510: only a loop key may call it; `darpan api` does not list it. */
  loopOnly?: true
}

export function loadAllowedMethods(): AllowedMethod[] {
  return JSON.parse(readFileSync(new URL('./allowed-methods.json', import.meta.url), 'utf8')) as AllowedMethod[]
}

const NONE = { type: 'object', properties: {} } as const satisfies JsonSchemaObject
const log = (ctx: Ctx, line: string) => ctx.log?.(line)

/** Open a page in the person's browser. Best effort: the URL is also printed. */
export function spawnOpen(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {
    // The URL was printed; the person can open it by hand.
  }
}

/** Darpan instances we know: backend host -> the app host that serves its sign-in page. */
const KNOWN_APP_HOSTS: Record<string, string> = {
  'api.drpn.ai': 'app.drpn.ai',
  'api-next.drpn.ai': 'app.drpn.ai',
  'uat-aws.drpn.ai': 'app-uat.drpn.ai',
  'sm-darpan-maarg.hotwax.io': 'sm-darpan.hotwax.io',
}

/** The sign-in page URL when it is safe to open: http(s), no credentials, a single-slash path, and a host that is
 *  the instance itself, the --app-url host, or the known app host of a known Darpan instance. Otherwise null. */
export function safeSignInUrl(instanceUrl: string, appUrl: string | undefined, verificationUrl: string, verificationPath: string): string | null {
  try {
    if (!/^\/(?![/\\])/.test(verificationPath)) return null
    const instance = new URL(instanceUrl)
    const app = appUrl ? new URL(appUrl) : null
    if (app && !['http:', 'https:'].includes(app.protocol)) return null
    const page = app ? new URL(`${app.origin}${verificationPath}`) : new URL(verificationUrl)
    if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password) return null
    if (app) return page.href
    const host = page.hostname.toLowerCase()
    const ours = instance.hostname.toLowerCase()
    return host === ours || host === KNOWN_APP_HOSTS[ours] ? page.href : null
  } catch {
    return null
  }
}

interface SessionInfo {
  activeTenantPermissionGroupIds?: string[]
  username?: string
  displayName?: string
  activeTenantUserGroupId?: string
  activeTenantLabel?: string
  availableTenants?: { userGroupId: string; label: string }[]
  canViewActiveTenantData?: boolean
  canRunActiveTenantReconciliation?: boolean
  canEditActiveTenantData?: boolean
  canManageDarpanCore?: boolean
}

async function sessionInfo(ctx: Ctx, tenant?: string): Promise<SessionInfo> {
  const result = await ctx.session.call<{ sessionInfo?: SessionInfo }>('facade.AuthFacadeServices.get#SessionInfo', {}, tenant === undefined ? {} : { tenant })
  return result.sessionInfo ?? {}
}

/** The role in the tenant, from its permission groups, highest first. canManageDarpanCore is Darpan-wide (staff),
 *  not a tenant role, so it is reported separately as darpanStaff. */
const ROLE_BY_GROUP: [string, string][] = [
  ['DARPAN_TENANT_ADMIN', 'admin'],
  ['DARPAN_COMPANY_EDITOR', 'editor'],
  ['DARPAN_TENANT_USER', 'user'],
  ['DARPAN_COMPANY_VIEW_ONLY', 'view'],
]
export function role(info: SessionInfo): string {
  const groups = info.activeTenantPermissionGroupIds ?? []
  return ROLE_BY_GROUP.find(([group]) => groups.includes(group))?.[1] ?? 'none'
}

const login: Command = {
  name: 'login',
  summary: 'login [--instance <url>] [--name <n>] [--app-url <url>]   sign in through the browser',
  description: 'Sign in to a Darpan instance: shows a code, opens the approval page, waits for you to enter the code there.',
  input: {
    type: 'object',
    properties: {
      instance: { type: 'string', description: 'Backend URL', default: 'https://api.drpn.ai' },
      name: { type: 'string', description: 'Name to save this instance under', default: 'prod' },
      appUrl: { type: 'string', description: 'App base URL to open instead of the one the backend names (local dev: http://localhost:5173)' },
    },
  },
  tenant: 'none',
  auth: false,
  async run(ctx, args) {
    const url = String(args.instance || 'https://api.drpn.ai').replace(/\/+$/, '')
    const name = String(args.name || 'prod')
    const anon = createSession({ url }, ctx.fetchImpl)
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const begun = await anon.call<{ deviceCode: string; userCode: string; verificationUrl: string; verificationPath: string; expiresInSeconds?: number; intervalSeconds?: number }>(
      'facade.CliAuthFacadeServices.start#CliLogin',
      { hostLabel: hostname() },
      { anonymous: true },
    )
    // R18: the code is typed on the page, never carried in a URL.
    const saved = ctx.config.instances[name]
    const appUrl = args.appUrl ? String(args.appUrl) : saved?.url === url ? saved.appUrl : undefined
    const page = safeSignInUrl(url, appUrl, begun.verificationUrl, begun.verificationPath)
    // DAR-BE-209: no one can approve a sign-in for a person the CLI is not on for, so it ends denied or expired; say where to ask.
    const askAt = page ? new URL('/settings/user', page).toString() : "your Darpan app's /settings/user"
    const ask = ` If Approve CLI said the CLI is not turned on for you, ask for it in User settings: ${askAt}`
    log(ctx, `Enter this code in your browser: ${begun.userCode}`)
    if (page) {
      log(ctx, `Approval page: ${page}`)
      ctx.openUrl(page)
    } else {
      log(ctx, `Not opening the approval page automatically (${stripControl(String(begun.verificationUrl))}); open your Darpan app's /cli-login page yourself.`)
    }

    const intervalMs = Math.max(1, Number(begun.intervalSeconds) || 3) * 1000
    const deadline = Date.now() + (Number(begun.expiresInSeconds) || 600) * 1000
    for (;;) {
      if (Date.now() > deadline) throw new CliError(`The sign-in code expired before it was approved.${ask}`, EXIT.unauthenticated, LOGIN_HINT)
      await sleep(intervalMs)
      const polled = await anon.call<{ status: string; authToken?: string; authTokenExpiresInSeconds?: number; username?: string }>(
        'facade.CliAuthFacadeServices.poll#CliLogin',
        { deviceCode: begun.deviceCode },
        { anonymous: true },
      )
      if (polled.status === 'PENDING') continue
      if (polled.status === 'DENIED') throw new CliError(`The sign-in was cancelled in the browser.${ask}`, EXIT.unauthenticated, LOGIN_HINT)
      if (polled.status !== 'APPROVED' || !polled.authToken) throw new CliError(`The sign-in code expired or was already used.${ask}`, EXIT.unauthenticated, LOGIN_HINT)
      const expires = polled.authTokenExpiresInSeconds ? new Date(Date.now() + polled.authTokenExpiresInSeconds * 1000).toISOString() : undefined
      const previous = ctx.config.instances[name]
      ctx.config.instances[name] = { url, token: polled.authToken, tokenExpiresAt: expires, tenant: previous?.url === url ? previous.tenant : undefined, appUrl }
      ctx.config.current = name
      saveConfig(ctx.dir, ctx.config)
      return { signedIn: true, instance: name, url, username: polled.username, tokenExpiresAt: expires, next: 'darpan tenants, then darpan tenant use <id>' }
    }
  },
}

const logout: Command = {
  name: 'logout',
  summary: 'logout                                  end this CLI session',
  description: 'Revoke the CLI session on the server and forget the stored key.',
  input: NONE,
  tenant: 'none',
  async run(ctx) {
    const found = currentInstance(ctx.config)
    if (!found) return { signedOut: true }
    // Revoked on the server only when it said so, or when it says the key is already dead (exit 3).
    let revoked = false
    try {
      await ctx.session.call('facade.CliAuthFacadeServices.logout#CliSession', {}, { tenant: '' })
      revoked = true
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT.unauthenticated) revoked = true
    }
    dropToken(ctx.config, found.name)
    saveConfig(ctx.dir, ctx.config)
    return { signedOut: true, revokedOnServer: revoked }
  },
}

const whoami: Command = {
  name: 'whoami',
  summary: 'whoami                                  who you are, the tenant and your role',
  description: 'The signed-in person, the instance, the tenant this call runs in and the role there.',
  input: NONE,
  tenant: 'optional',
  async run(ctx) {
    const found = currentInstance(ctx.config)!
    const info = await sessionInfo(ctx)
    // The call's tenant (--tenant / the MCP tenant argument, else the saved choice), as the server resolved it.
    const id = ctx.tenant ? (info.activeTenantUserGroupId ?? ctx.tenant) : undefined
    const label = info.availableTenants?.find((t) => t.userGroupId === id)?.label ?? (info.activeTenantUserGroupId === id ? info.activeTenantLabel : undefined)
    return {
      username: info.username,
      displayName: info.displayName,
      instance: { name: found.name, url: found.instance.url },
      tenant: id ? { id, label } : null,
      role: id ? role(info) : null,
      ...(info.canManageDarpanCore ? { darpanStaff: true } : {}),
    }
  },
}

const tenants: Command = {
  name: 'tenants',
  summary: 'tenants                                 the tenants you can work in',
  description: 'Your tenants; the one this CLI uses is marked current.',
  input: NONE,
  tenant: 'none',
  async run(ctx) {
    const current = currentInstance(ctx.config)!.instance.tenant
    const info = await sessionInfo(ctx, '')
    return { tenants: (info.availableTenants ?? []).map((t) => ({ id: t.userGroupId, label: t.label, current: t.userGroupId === current })) }
  },
}

const tenantUse: Command = {
  name: 'tenant use',
  summary: 'tenant use <id-or-label>                choose the tenant for later commands (local only)',
  description: 'Choose the tenant this CLI works in. Stored in the local config only; the app\'s own active tenant is not changed.',
  input: { type: 'object', properties: { tenant: { type: 'string', description: 'Tenant id or label' } }, required: ['tenant'] },
  tenant: 'none',
  positional: ['tenant'],
  async run(ctx, args) {
    const wanted = String(args.tenant ?? '').trim()
    if (!wanted) throw new CliError('tenant use needs a tenant id or label.', EXIT.usage, 'run `darpan tenants`')
    const info = await sessionInfo(ctx, '')
    const all = info.availableTenants ?? []
    const exact = all.filter((t) => t.userGroupId === wanted)
    const matches = exact.length > 0 ? exact : all.filter((t) => t.label.toLowerCase() === wanted.toLowerCase() || t.userGroupId.toLowerCase() === wanted.toLowerCase())
    if (matches.length !== 1) {
      throw new CliError(matches.length === 0 ? `"${wanted}" is not one of your tenants.` : `"${wanted}" matches more than one tenant.`, EXIT.usage, 'run `darpan tenants` and use the id')
    }
    const found = currentInstance(ctx.config)!
    found.instance.tenant = matches[0]!.userGroupId
    saveConfig(ctx.dir, ctx.config)
    return { tenant: { id: matches[0]!.userGroupId, label: matches[0]!.label } }
  },
}

const api: Command = {
  name: 'api',
  summary: 'api                                     the methods `darpan call` may use',
  description: 'The allowlisted Darpan methods with a one-line description each.',
  input: NONE,
  tenant: 'none',
  auth: false,
  async run() {
    const methods = loadAllowedMethods().filter((m) => !m.loopOnly)
    return { count: methods.length, methods }
  },
}

const call: Command = {
  name: 'call',
  summary: 'call <method> [--params <json>] [--yes]  call one allowlisted method',
  description: 'Call one method listed by `darpan api`, or a loop-only method a loop key may call, as you, in the chosen tenant. A method marked writes: true changes something and is sent only with --yes; the server still checks your role, exactly as in the app.',
  input: {
    type: 'object',
    properties: {
      method: { type: 'string', description: 'Method name from `darpan api` (or a loop-only method, for a loop key)' },
      params: { type: 'object', description: 'Method parameters' },
      yes: { type: 'boolean', description: 'Send a method that changes something (writes: true in `darpan api`)' },
    },
    required: ['method'],
  },
  tenant: 'required',
  positional: ['method'],
  async run(ctx, args) {
    const method = String(args.method ?? '')
    const allowed = loadAllowedMethods().find((m) => m.method === method)
    // Final review Important 2, defence in depth: never mint, approve or read a CLI sign-in from a CLI session (an
    // agent would print the new key into its transcript), whatever the allowlist file says.
    if (/#CliLogin/.test(method) || !allowed) {
      throw new CliError(`${method || '(none)'} is not available to the Darpan CLI.`, EXIT.forbidden, 'run `darpan api` for the methods you can call')
    }
    if (allowed.writes && args.yes !== true) {
      const inputs = (allowed.inputs ?? []).map((i) => (i.required ? `${i.name} (required)` : i.name)).join(', ')
      throw new CliError(`${method} changes something; nothing was sent. Inputs: ${inputs || 'none'}.`, EXIT.usage,
        'read the current record first, show the person what will change, then pass --params with these inputs and --yes')
    }
    return ctx.session.call(method, (args.params as object | undefined) ?? {})
  },
}

// ---------------------------------------------------------------------------------------------------------------
// Data commands (Task 10). Every method below must be on agent/allowed-methods.json; a test pins that.
// ---------------------------------------------------------------------------------------------------------------
const RECON = 'facade.ReconciliationFacadeServices'

type Row = Record<string, unknown>
const asRows = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : [])
const text = (value: unknown): string | undefined => (value === undefined || value === null || value === '' ? undefined : String(value))

/** A failure that must stop the command: not signed in, unreachable, throttled. Anything else can be reported per item. */
const isHard = (error: unknown): boolean => !(error instanceof CliError) || [EXIT.unreachable, EXIT.unauthenticated, EXIT.throttled].includes(error.exitCode)

/** An older instance also refuses at its CLI fence a method it does not list yet. */
const isFencedMethod = (error: unknown): boolean => error instanceof CliError && /not available to (the darpan cli|a darpan loop)/i.test(error.message)

/** The instance does not know the method (its system repo is not installed). */
const isUnknownMethod = (error: unknown): boolean =>
  error instanceof CliError && error.exitCode === EXIT.failed && /no service|service .*not found|unknown (service|method)|could not find|no such|does not exist|not installed/i.test(error.message)

interface SystemKind {
  system: 'NetSuite' | 'HotWax OMS' | 'Shopify'
  method: string
  rows: string
  idKey: string
  configType: string
}

const SYSTEM_KINDS: SystemKind[] = [
  { system: 'NetSuite', method: 'facade.NetSuiteQueryFacadeServices.list#NsAgentConnections', rows: 'connections', idKey: 'nsAuthConfigId', configType: 'SCFG_NS_AUTH' },
  { system: 'HotWax OMS', method: 'facade.HotWaxOmsFacadeServices.list#HotWaxOmsRestSourceConfigs', rows: 'omsRestSourceConfigs', idKey: 'omsRestSourceConfigId', configType: 'SCFG_HOTWAX_OMS' },
  { system: 'Shopify', method: 'facade.ShopifyFacadeServices.list#ShopifyAuthConfigs', rows: 'shopifyAuthConfigs', idKey: 'shopifyAuthConfigId', configType: 'SCFG_SHOPIFY_AUTH' },
]

interface Connection {
  system: SystemKind['system']
  connectionId: string
  name: string
  description: string
  endpoints: { label: string; enabled: boolean }[]
}

/** Every connection the person's tenant can query. Only the allowlisted keys leave this function. */
async function listConnections(ctx: Ctx): Promise<{ connections: Connection[]; unavailable: { system: string; reason: string }[] }> {
  const connections: Connection[] = []
  const unavailable: { system: string; reason: string }[] = []
  for (const kind of SYSTEM_KINDS) {
    let rows: Row[]
    try {
      rows = asRows((await ctx.session.call<Row>(kind.method, {}))[kind.rows])
    } catch (error) {
      if (isUnknownMethod(error)) continue
      if (isHard(error)) throw error
      unavailable.push({ system: kind.system, reason: stripControl((error as CliError).message) })
      continue
    }
    for (const row of rows) {
      const connectionId = text(row[kind.idKey])
      if (!connectionId || row.isActive === 'N' || row.isActive === false) continue
      let endpoints: Connection['endpoints'] = []
      try {
        const listed = await ctx.session.call<Row>('facade.SourceEndpointFacadeServices.list#SourceConfigEndpoints', { configTypeEnumId: kind.configType, configId: connectionId })
        endpoints = asRows(listed.endpoints).map((e) => ({ label: text(e.endpointLabel) ?? '', enabled: e.isEnabled !== false }))
      } catch (error) {
        if (isHard(error)) throw error
      }
      const description = text(row.description) ?? ''
      connections.push({ system: kind.system, connectionId, name: description || connectionId, description, endpoints })
    }
  }
  return { connections, unavailable }
}

// DRP-165 / DRP-180: each system numbers its connections on its own, so HotWax OMS and Shopify can both have
// 100003. A bare id names a connection only when one system has it; `system:id` names it either way.
const SYSTEM_PREFIXES: Record<string, SystemKind['system']> = { netsuite: 'NetSuite', ns: 'NetSuite', hotwax: 'HotWax OMS', hotwaxoms: 'HotWax OMS', oms: 'HotWax OMS', shopify: 'Shopify' }
const REF_PREFIX: Record<SystemKind['system'], string> = { NetSuite: 'netsuite', 'HotWax OMS': 'hotwax', Shopify: 'shopify' }
const connectionRef = (c: Connection) => `${REF_PREFIX[c.system]}:${c.connectionId}`

/** The connection `raw` names, and the handle to show back: the bare id, or system:id when another system shares it. */
async function resolveConnection(ctx: Ctx, raw: string): Promise<{ found: Connection; handle: string }> {
  const { connections } = await listConnections(ctx)
  const colon = raw.indexOf(':')
  const system = colon > 0 ? SYSTEM_PREFIXES[raw.slice(0, colon).toLowerCase().replace(/[^a-z]/g, '')] : undefined
  const id = system ? raw.slice(colon + 1).trim() : raw
  const sameId = connections.filter((c) => c.connectionId === id)
  const matches = system ? sameId.filter((c) => c.system === system) : sameId
  if (matches.length === 1) {
    const found = matches[0]!
    return { found, handle: sameId.length > 1 ? connectionRef(found) : id }
  }
  if (matches.length > 1) {
    throw usageError(`Connection ${id} is in more than one system: ${matches.map((c) => `${connectionRef(c)} (${c.name})`).join(', ')}.`, `name one, e.g. ${connectionRef(matches[matches.length - 1]!)}`)
  }
  if (colon > 0 && !system) throw usageError(`"${raw.slice(0, colon)}" is not a system.`, 'prefix the id with netsuite:, hotwax: or shopify:, or give the bare id')
  throw usageError(`"${raw}" is not one of your connections.`, 'run `darpan systems` and use a connectionId from it')
}

const systems: Command = {
  name: 'systems',
  summary: 'systems                                 your NetSuite, HotWax OMS and Shopify connections',
  description:
    'Lists the systems this tenant can read: each NetSuite, HotWax OMS and Shopify connection with its name, description and the data it exposes. Use it first to learn which connectionId to give `describe` and `query run`. Returns no credentials, hosts or keys.',
  input: NONE,
  tenant: 'required',
  async run(ctx) {
    const { connections, unavailable } = await listConnections(ctx)
    return unavailable.length > 0 ? { connections, unavailable } : { connections }
  },
}

/** Saved-run sources, described without extract parameters. */
function describeSources(run: Row): Row[] {
  return asRows(run.systemOptions).map((o) => ({
    label: text(o.label),
    side: text(o.fileSide),
    source: text(o.sourceTypeLabel),
    connectionId: text(o.sourceConfigId),
    idField: text(o.idFieldExpression),
  }))
}

async function allSavedRuns(ctx: Ctx): Promise<Row[]> {
  const runs: Row[] = []
  for (let page = 0; page < 50; page += 1) {
    const result = await ctx.session.call<Row>(`${RECON}.list#SavedRuns`, { pageIndex: page, pageSize: 200 })
    runs.push(...asRows(result.savedRuns))
    const pagination = (result.pagination ?? {}) as Row
    if (page + 1 >= Number(pagination.pageCount ?? 1)) break
  }
  return runs
}

const runSummary = (run: Row) => ({
  savedRunId: text(run.savedRunId),
  runName: text(run.runName),
  description: text(run.description),
  runType: text(run.runType),
  isActive: run.isActive !== false,
  sources: describeSources(run),
})

/** A saved run reads this connection: same id, and the same config type when the run stores one. */
const readsConnection = (run: Row, connection: Connection) => {
  const configType = SYSTEM_KINDS.find((k) => k.system === connection.system)!.configType
  return asRows(run.systemOptions).some((o) => o.sourceConfigId === connection.connectionId && (!o.sourceConfigType || o.sourceConfigType === configType))
}

const describe: Command = {
  name: 'describe',
  summary: 'describe <connectionId>                 what a connection holds and how to query it',
  description:
    'Explains one connection from `systems`: for NetSuite its queryable record types and saved SuiteQL queries, for HotWax OMS or Shopify its GraphQL schema, plus the saved runs that read it and the exact `darpan query run` flags to ask it a fresh question. Use it before writing a query. When two systems share an id, name the system: shopify:100003.',
  input: { type: 'object', properties: { connectionId: { type: 'string', description: 'A connectionId from `darpan systems`, or system:id (netsuite:, hotwax:, shopify:) when two systems share it' } }, required: ['connectionId'] },
  tenant: 'required',
  positional: ['connectionId'],
  async run(ctx, args) {
    const id = String(args.connectionId ?? '').trim()
    if (!id) throw usageError('describe needs a connectionId.', 'run `darpan systems`')
    const { found, handle } = await resolveConnection(ctx, id)
    const connectionId = found.connectionId
    const savedRuns = (await allSavedRuns(ctx)).filter((r) => readsConnection(r, found)).map(runSummary)
    const base = { system: found.system, connectionId, name: found.name }

    if (found.system === 'NetSuite') {
      const options = await ctx.session.call<Row>('facade.NetSuiteQueryFacadeServices.get#NsSuiteQlQueryOptions', {})
      const queries = await ctx.session.call<Row>('facade.NetSuiteQueryFacadeServices.list#NsSuiteQlSourceQueries', {})
      return {
        ...base,
        howToQuery: `darpan query run --connection ${handle} --suiteql "<SELECT ...>" [--limit 200] [--offset 0]   (one read-only SELECT; up to 2,000 rows a call)`,
        savedRuns,
        recordTypes: options.options ?? {},
        savedQueries: asRows(queries.queries),
      }
    }
    const isOms = found.system === 'HotWax OMS'
    let schema: unknown = null
    let schemaUnavailable: string | undefined
    try {
      const result = await ctx.session.call<Row>(
        isOms ? 'facade.HotWaxOmsFacadeServices.get#OmsGraphqlSchema' : 'facade.ShopifyFacadeServices.get#ShopifyGraphqlSchema',
        isOms ? { omsRestSourceConfigId: connectionId } : { shopifyAuthConfigId: connectionId },
      )
      schema = result.schema ?? null
    } catch (error) {
      if (isHard(error)) throw error
      schemaUnavailable = stripControl((error as CliError).message)
    }
    return {
      ...base,
      howToQuery: `darpan query run --connection ${handle} --graphql "<query>" [--variables '<json>']   (read-only GraphQL; answers over 5 MB are refused, so ask for fewer fields)`,
      savedRuns,
      schema,
      ...(schemaUnavailable ? { schemaUnavailable } : {}),
    }
  },
}

const runs: Command = {
  name: 'runs',
  summary: 'runs                                    the saved runs (reconciliations) you can start',
  description:
    'Lists the tenant\'s saved runs: each comparison between two systems (for example Shopify against NetSuite orders) with the connections it reads. Use it to find the savedRunId to start with `run start` or to read with `result`.',
  input: NONE,
  tenant: 'required',
  async run(ctx) {
    const all = (await allSavedRuns(ctx)).map(runSummary)
    return { count: all.length, runs: all }
  },
}

const LOCAL_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/

function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/** The window the app sends (flowchartRunState.buildRunPayload): whole days, --thru included. The backend requires
 *  windowStartDate/windowEndDate and re-anchors them to the tenant's time zone from the local dates, whose end is
 *  exclusive, so --thru becomes the day after. Task 14 live check: local dates alone were refused. */
function runWindow(from: string | undefined, thru: string | undefined): Row {
  for (const [flag, value] of [['--from', from], ['--thru', thru]] as const) {
    if (value && (!LOCAL_DATE.test(value) || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value)) {
      throw usageError(`${flag} is a date, YYYY-MM-DD`, 'run `darpan run start --help`')
    }
  }
  if (!from && !thru) return {}
  if (!from) throw usageError('--thru needs --from.', 'run `darpan run start --help`')
  const last = thru ?? from
  if (last < from) throw usageError('--thru is before --from.', 'run `darpan run start --help`')
  const endExclusive = nextDay(last)
  return {
    windowStartDate: `${from}T00:00:00.000Z`,
    windowEndDate: `${endExclusive}T00:00:00.000Z`,
    windowStartLocalDate: from,
    windowEndLocalDate: endExclusive,
  }
}

const runStart: Command = {
  name: 'run start',
  summary: 'run start <savedRunId> [--from D] [--thru D]   run a saved run now',
  description:
    'Runs one saved run now and returns its run id and a summary of the differences found. A saved run that reads a system (API or database) needs a window: --from and --thru are whole days in the tenant\'s time zone, --thru included (--from alone is one day). Use `run wait` if it is still going, then `result` to read the differences. Runs in your tenant under your own role.',
  input: {
    type: 'object',
    properties: {
      savedRunId: { type: 'string', description: 'A savedRunId from `darpan runs`' },
      from: { type: 'string', description: 'First day of the window, YYYY-MM-DD (tenant time zone)' },
      thru: { type: 'string', description: 'Last day of the window, included, YYYY-MM-DD; defaults to --from' },
      reconciliationId: { type: 'string', description: 'Start a reconciliation by its id instead of a saved run (advanced)' },
    },
  },
  tenant: 'required',
  positional: ['savedRunId'],
  async run(ctx, args) {
    const savedRunId = text(args.savedRunId)
    const reconciliationId = text(args.reconciliationId)
    const from = text(args.from)
    const thru = text(args.thru)
    if (!savedRunId && !reconciliationId) throw usageError('run start needs a savedRunId.', 'run `darpan runs`')
    const window = runWindow(from, thru)
    if (!savedRunId) {
      const started = await ctx.session.call<Row>(`${RECON}.run#Reconciliation`, { reconciliationId, ...window })
      return { started: true, executionId: text(started.reconciliationExecutionId), next: 'darpan runs, then darpan result <savedRunId> once it finishes' }
    }
    const result = await ctx.session.call<Row>(`${RECON}.run#SavedRunDiff`, { savedRunId, ...window })
    const run = (result.runResult ?? {}) as Row
    const output = (run.generatedOutput ?? {}) as Row
    const runId = text(run.reconciliationRunResultId) ?? text(output.reconciliationRunResultId)
    return {
      savedRunId,
      runName: text(run.runName),
      runId,
      status: text(output.statusLabel) ?? text(output.statusEnumId),
      totalDifferences: output.totalDifferences,
      onlyInFile1Count: output.onlyInFile1Count,
      onlyInFile2Count: output.onlyInFile2Count,
      resultFile: text(output.fileName),
      validationErrors: run.validationErrors,
      processingWarnings: run.processingWarnings,
      next: output.resultAvailable === true ? `darpan result ${savedRunId}` : `darpan run wait ${runId}`,
    }
  },
}

async function runStatus(ctx: Ctx, runId: string): Promise<Row> {
  const s = await ctx.session.call<Row>(`${RECON}.get#ReconciliationRunStatus`, { reconciliationRunResultId: runId })
  return {
    runId,
    statusEnumId: text(s.statusEnumId),
    currentStage: text(s.currentStage),
    progressPercent: s.progressPercent,
    startedDate: s.startedDate,
    completedDate: s.completedDate,
    errorMessage: text(s.errorMessage),
    errorDetail: text(s.errorDetail),
    steps: s.steps,
    resultFileName: text(s.resultFileName),
  }
}

const statusOf = (s: Row) => String(s.statusEnumId ?? '')
// AutomationExecStatus (data/AutomationSeedData.xml). PENDING and RUNNING keep polling; every other status ends the wait.
const STILL_GOING = new Set(['AUT_STAT_PENDING', 'AUT_STAT_RUNNING'])
const ENDED_OK: Record<string, string | undefined> = {
  AUT_STAT_SUCCESS: undefined,
  AUT_STAT_NO_DATA: 'The run finished but found no input data to compare.',
  AUT_STAT_SKIP_DUP: 'The run was skipped as a duplicate of one already done.',
  // DAR-BE-415 (Aditi 2026-12-09): a partial run exits like success; Darpan's alerts room carries the error
  AUT_STAT_PARTIAL: 'The run finished, but some records were not checked.',
}
const ENDED_BAD: Record<string, string> = {
  AUT_STAT_FAILED: 'failed',
  AUT_STAT_CANCELLED: 'was cancelled',
  AUT_STAT_DEAD_LETTER: 'failed after exhausting its retries',
  AUT_STAT_NOT_RUN: 'was not run (a question above it in the flowchart failed or was switched off)',
}

const needRunId = (args: Record<string, unknown>): string => {
  const id = text(args.runId)
  if (!id) throw usageError('A run id is needed.', 'run `darpan run start <savedRunId>` to get one')
  return id
}

const runStatusCommand: Command = {
  name: 'run status',
  summary: 'run status <runId>                      progress of one run',
  description: 'Shows where one run is: its status, current stage, percent done, any error, and the result file once written. Use the run id that `run start` returned.',
  input: { type: 'object', properties: { runId: { type: 'string', description: 'Run id from `run start`' } }, required: ['runId'] },
  tenant: 'required',
  positional: ['runId'],
  async run(ctx, args) {
    return runStatus(ctx, needRunId(args))
  },
}

const POLL_SECONDS = 5

const runWait: Command = {
  name: 'run wait',
  summary: 'run wait <runId> [--timeout 900]       wait for a run to finish',
  description:
    'Waits for one run to finish (checking every few seconds, 900 seconds at most) and returns its final status. Exits with an error if the run failed or was cancelled, or is still going at the timeout. Then read it with `result`.',
  input: {
    type: 'object',
    properties: { runId: { type: 'string', description: 'Run id from `run start`' }, timeout: { type: 'number', description: 'Seconds to wait', default: 900 } },
    required: ['runId'],
  },
  tenant: 'required',
  positional: ['runId'],
  async run(ctx, args) {
    const runId = needRunId(args)
    const timeout = args.timeout === undefined ? 900 : Number(args.timeout)
    if (!Number.isFinite(timeout) || timeout < 0) throw usageError('--timeout is a number of seconds.', 'example: --timeout 900')
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let waited = 0; ; waited += POLL_SECONDS) {
      const status = await runStatus(ctx, runId)
      const id = statusOf(status)
      if (id in ENDED_OK) return { ...status, done: true, ...(ENDED_OK[id] ? { note: ENDED_OK[id] } : {}) }
      if (!STILL_GOING.has(id)) {
        const what = ENDED_BAD[id] ?? `ended with the unrecognised status "${id || 'none'}"`
        throw new CliError(`The run ${what}${status.errorMessage ? `: ${status.errorMessage}` : '.'}`, EXIT.failed, `darpan run status ${runId} shows the steps; fix the cause and start the run again`)
      }
      if (waited >= timeout) throw new CliError(`Run ${runId} is still running after ${waited} seconds.`, EXIT.failed, `darpan run wait ${runId} --timeout ${Math.max(timeout, 60) * 2}`)
      log(ctx, `Run ${runId}: ${status.currentStage ?? 'working'}${status.progressPercent === undefined ? '' : ` (${status.progressPercent}%)`}`)
      await sleep(POLL_SECONDS * 1000)
    }
  },
}

const FILE_NAME = /\.[A-Za-z0-9]+$/

const result: Command = {
  name: 'result',
  summary: 'result <savedRunId|file> [--differences] [--first N]   read a run result',
  description:
    'Reads the newest result of a saved run (or a result file by name): the totals and how many differences fall in each bucket. Add --differences to list the differing records (--first N of them, up to 200; --page for the next page); add --content for the raw result file.',
  input: {
    type: 'object',
    properties: {
      target: { type: 'string', description: 'A savedRunId from `darpan runs`, or a result file name' },
      differences: { type: 'boolean', description: 'List the differing records' },
      first: { type: 'integer', description: 'How many differences to list, 1 to 200', default: 50 },
      page: { type: 'number', description: 'Page of differences, from 0' },
      buckets: { type: 'string', description: 'Only these differences: file-1, file-2, rule (comma list)' },
      search: { type: 'string', description: 'Only records whose id contains this text' },
      conclusionCode: { type: 'string', description: 'Only differences with this conclusion code' },
      content: { type: 'boolean', description: 'Return the raw result file instead' },
    },
    required: ['target'],
  },
  tenant: 'required',
  positional: ['target'],
  async run(ctx, args) {
    const target = text(args.target)
    if (!target) throw usageError('result needs a savedRunId or a result file name.', 'run `darpan runs`')
    const first = args.first === undefined ? '50' : String(args.first)
    if (!/^[1-9][0-9]*$/.test(first) || Number(first) > 200) throw usageError('--first is a number from 1 to 200', 'example: --first 50')
    let fileName = target
    let output: Row | undefined
    if (!FILE_NAME.test(target)) {
      const listed = await ctx.session.call<Row>(`${RECON}.list#GeneratedOutputs`, { savedRunId: target, pageIndex: 0, pageSize: 20 })
      output = asRows(listed.generatedOutputs)[0]
      if (!output || !text(output.fileName)) throw new CliError(`Saved run ${target} has no result yet.`, EXIT.failed, `darpan run start ${target}`)
      fileName = String(output.fileName)
    }
    if (args.content === true) {
      const file = await ctx.session.call<Row>(`${RECON}.get#GeneratedOutput`, { fileName })
      return { fileName, output, content: file.outputFile }
    }
    const listing = args.differences === true
    const params: Row = { fileName, pageIndex: listing ? Number(args.page ?? 0) : 0, pageSize: listing ? Number(first) : 1, includeFacets: true }
    for (const key of ['buckets', 'search', 'conclusionCode'] as const) if (text(args[key])) params[key] = String(args[key])
    const diffs = await ctx.session.call<Row>(`${RECON}.get#GeneratedOutputDifferences`, params)
    const { ok: _ok, messages: _messages, errors: _errors, differences, ...summary } = diffs
    return { fileName, output, ...summary, ...(listing ? { differences } : {}) }
  },
}

const audits: Command = {
  name: 'audits',
  summary: 'audits                                  the audits that run for this tenant',
  description: 'Lists the tenant\'s audits with the id to pass to `report --audit` and `findings list --audit`.',
  input: NONE,
  tenant: 'required',
  async run(ctx) {
    return { audits: await tenantAudits(ctx) }
  },
}

async function tenantAudits(ctx: Ctx): Promise<Row[]> {
  const listed = await ctx.session.call<Row>('facade.AuditFacadeServices.get#Audits', {})
  return asRows(listed.audits).map((a) => (a.audit ?? a) as Row)
}

// The audit page's own documents (darpan.audit.report/v1, darpan.audit.finding/v1) over JSON-RPC, DAR-CLI-004: the
// JSON is primary and carries every record field the page shows; the GraphQL types are a reshaped subset.
const AUDIT = 'facade.AuditFacadeServices'
const AUDIT_PROP = { type: 'string', description: 'Audit code from `darpan audits`; the tenant\'s only audit when left out' } as const
const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const CODE_RE = /^[A-Za-z0-9_-]+$/

/**
 * The audit code and, when given, the other values held to their shape, all checked before any request. With no --audit,
 * the tenant's only audit, whatever its code (one tenant's is hotwax-to-shopify-audit); none or several is a usage error.
 */
async function auditParams(ctx: Ctx, args: Record<string, unknown>, keys: { date?: boolean; period?: boolean; statement?: boolean; check?: boolean } = {}): Promise<Row> {
  const given = text(args.audit)
  if (given !== undefined && !/^[a-z0-9-]+$/.test(given)) throw usageError('--audit is an audit code from `darpan audits`', 'run `darpan audits`')
  const params: Row = {}
  const date = keys.date ? text(args.date) : undefined
  if (date !== undefined && !DAY_RE.test(date)) throw usageError('--date is YYYY-MM-DD', 'example: --date 2026-10-08')
  const period = keys.period ? text(args.period) : undefined
  if (period !== undefined && !PERIOD_RE.test(period)) throw usageError('--period is a period such as 2026-10 or 2026-Q4', 'example: --period 2026-10')
  const statement = keys.statement ? text(args.statement) : undefined
  if (statement !== undefined && !CODE_RE.test(statement)) throw usageError('--statement is one statement id, such as R2', 'run `darpan audit settings`')
  const check = keys.check ? text(args.check) : undefined
  if (check !== undefined && !CODE_RE.test(check)) throw usageError('--check is a check code, such as invoices-without-etail-id', 'run `darpan audit settings`')
  for (const [key, value] of Object.entries({ date, period, statement, check })) if (value !== undefined) params[key] = value
  return { audit: given ?? (await onlyAudit(ctx)), ...params }
}

async function onlyAudit(ctx: Ctx): Promise<string> {
  const codes = (await tenantAudits(ctx)).map((a) => text(a.id)).filter((id): id is string => !!id)
  if (codes.length === 1) return codes[0]!
  if (!codes.length) throw usageError('This tenant has no audit.', 'run `darpan audits`')
  throw usageError(`This tenant has several audits (${codes.join(', ')}); pick one with --audit.`, 'run `darpan audits`')
}

function findingId(value: unknown, command: string): string {
  const id = text(value)
  if (!id) throw usageError(`${command} needs a finding id, e.g. F-20790`, 'run `darpan findings list`')
  if (!CODE_RE.test(id)) throw usageError('a finding id looks like F-20790', 'run `darpan findings list`')
  return id
}

const report: Command = {
  name: 'report',
  summary: 'report [--audit <code>] [--date D] [--period P]   an audit report',
  description:
    'The audit report for one morning, as the audit page shows it (darpan.audit.report/v1): whether every source was read and every check ran, how many findings are open, new and fixed by category and statement, and up to 50 findings per statement with their records. Defaults to the tenant\'s only audit, today. --period picks a period still being extended, e.g. 2026-10.',
  input: {
    type: 'object',
    properties: {
      audit: AUDIT_PROP,
      date: { type: 'string', description: 'The morning, YYYY-MM-DD; today in the tenant zone when left out' },
      period: { type: 'string', description: 'Which period\'s run, e.g. 2026-10 while October is extended' },
    },
  },
  tenant: 'required',
  async run(ctx, args) {
    const listed = await ctx.session.call<Row>(`${AUDIT}.get#AuditReport`, await auditParams(ctx, args, { date: true, period: true }))
    if (!listed.report) throw new CliError('No report for that audit and morning.', EXIT.failed, 'run `darpan audits`, or try another --date')
    return listed.report
  },
}

const FINDINGS_PROPS: JsonSchemaObject['properties'] = {
  audit: { type: 'string', description: 'Audit code from `darpan audits`' },
  statement: { type: 'string', description: 'Rule id or list, e.g. R2,R8' },
  category: { type: 'string', description: 'Category id such as returns or refundsAndCredits (comma list)' },
  state: { type: 'string', description: 'open or fixed (comma list)' },
  period: { type: 'string', description: 'A year, quarter, month or day: 2026-10, 2026-Q4' },
  since: { type: 'string', description: 'First found on or after YYYY-MM-DD' },
  sort: { type: 'string', description: 'first-found or statement', default: 'first-found' },
  reverse: { type: 'boolean', description: 'Newest or last first' },
  first: { type: 'integer', description: 'Page size, 1 to 100', default: 50 },
  after: { type: 'string', description: 'Cursor from pageInfo.endCursor for the next page' },
  all: { type: 'boolean', description: 'Follow every page and return one document' },
}

const findingsList: Command = {
  name: 'findings list',
  summary: 'findings list [--state S] [--statement R] [--period P] [--all]   audit findings',
  description:
    'Lists audit findings: the orders, returns or payments that do not line up between systems. Filter by rule, category, state (open, fixed), period and first-found date. One page by default (pass --after for the next); --all follows every page into one document.',
  input: { type: 'object', properties: FINDINGS_PROPS },
  tenant: 'required',
  async run(ctx, args) {
    return listFindings(ctx.session, buildFindingsQuery(args), ctx.sleep)
  },
}

const findingsShow: Command = {
  name: 'findings show',
  summary: 'findings show <id>                      one finding in full',
  description:
    'One audit finding in full, as the audit page shows it (darpan.audit.finding/v1): every record involved in each system with its order, customer, SKU, location, channel, dates, totals and fulfilments, the evidence and amounts, the diagnosis, what to fix and where, and its history. Use an id such as F-20790 from `findings list` or `report`.',
  input: {
    type: 'object',
    properties: { id: { type: 'string', description: 'Finding id, such as F-20790' } },
    required: ['id'],
  },
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const id = findingId(args.id, 'findings show')
    const got = await ctx.session.call<Row>(`${AUDIT}.get#AuditFinding`, { findingId: id })
    if (!got.finding) throw new CliError(`Finding ${id} was not found.`, EXIT.failed, 'run `darpan findings list`')
    return got.finding
  },
}

const BY_ORDER_STATES = ['open', 'acknowledged', 'all']

const findingsByOrder: Command = {
  name: 'findings by-order',
  summary: 'findings by-order [--audit <code>] [--statement R] [--period P] [--state open|acknowledged|all]   open findings, one row per order',
  description:
    'Every open finding of one audit: one row per order with its lines folded under it and the line holding it up named, and one row per finding that is not about an order (a return, a credit memo), each with its statement, category and cause in words: the audit page\'s board past its 50, and its export. --state open (the default) leaves out the rows acknowledged today, as the report\'s open count does; acknowledged gives only those, all gives both. Leave out --statement for every statement, --period for every period.',
  input: {
    type: 'object',
    properties: {
      audit: AUDIT_PROP,
      statement: { type: 'string', description: 'One statement id, such as R2; every statement when left out' },
      period: { type: 'string', description: 'The report period, e.g. 2026-10; every period when left out' },
      state: { type: 'string', description: 'open (default): not acknowledged today; acknowledged: only those; all: both' },
    },
  },
  tenant: 'required',
  async run(ctx, args) {
    const state = text(args.state) ?? 'open'
    if (!BY_ORDER_STATES.includes(state)) throw usageError('--state is open, acknowledged or all', 'example: --state acknowledged')
    const params = await auditParams(ctx, args, { statement: true, period: true })
    // The service reads a blank state as every row.
    if (state !== 'all') params.state = state
    const listed = await ctx.session.call<Row>(`${AUDIT}.get#AuditFindingsByOrder`, params)
    return { ...params, findings: asRows(listed.findings) }
  },
}

const findingCount = (n: number): string => `${n} finding${n === 1 ? '' : 's'}`

/**
 * DAR-BE-502. What a re-check that has started came to: waits until none of its runs is queued or going, then names the findings
 * that were not read again (they are neither closed nor refreshed, and the page shows them as before). Never a failure: the
 * re-check itself did start, and an error here would read as a cue to start it again.
 */
async function recheckOutcome(ctx: Ctx, params: Row, timeout: number): Promise<Row> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  for (let waited = 0; ; waited += POLL_SECONDS) {
    let got: Row
    try {
      got = await ctx.session.call<Row>(`${AUDIT}.get#AuditRecheckProgress`, params)
    } catch (error) {
      if (!(error instanceof CliError)) throw error
      return { note: `The re-check started, but its progress could not be read: ${error.message}` }
    }
    // A Darpan older than this command does not say whether the runs are over, so there is nothing to wait for.
    if (typeof got.running !== 'boolean') return {}
    const unread = Number(got.notChecked ?? 0)
    const tally = { running: got.running, checked: got.checked, closed: got.closed }
    if (!got.running) {
      const ids = Array.isArray(got.notCheckedIds) ? got.notCheckedIds : []
      return {
        ...tally, notReadAgain: unread, notReadAgainIds: ids,
        ...(unread ? { note: `${findingCount(unread)} ${unread === 1 ? 'was' : 'were'} not read again and stay${unread === 1 ? 's' : ''} as before: both systems' filters set the record aside, its read failed, or no run was sent for it.` } : {}),
      }
    }
    if (waited >= timeout) return { ...tally, note: `The re-check is still going after ${waited} seconds: ${findingCount(unread)} not read yet.` }
    log(ctx, `Re-check: ${got.checked ?? 0} read, ${unread} to go`)
    await sleep(POLL_SECONDS * 1000)
  }
}

const findingsRecheck: Command = {
  name: 'findings recheck',
  summary: 'findings recheck <id> | --audit <id> --period <p> [--statement <s>]  re-check one finding, or every open one',
  description:
    'With a finding id: re-checks that finding\'s record now, as the audit page\'s Re-check does: its check runs for that record only, each system read by key, and the finding closes if the problem is gone or is refreshed with today\'s cause. With --audit and --period: re-checks every open finding of one statement (--statement) or of the whole audit, as "Re-check all" does — run it after applying a cause so its look-alikes move under it. Waits until its runs are over (900 seconds at most, --timeout to change it), then says how many findings were not read again and names them (notReadAgain, notReadAgainIds): those are neither closed nor refreshed. `findings show` / `report` have the rest. Needs user, editor or admin; writes nothing to NetSuite, HotWax OMS or Shopify.',
  input: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Finding id, such as F-20790' },
      audit: { type: 'string', description: 'The audit (re-check all), e.g. ACME_MC' },
      period: { type: 'string', description: 'The report\'s period, e.g. 2026-11 (re-check all)' },
      statement: { type: 'string', description: 'One statement\'s code, e.g. R10 (re-check all); blank = the whole audit' },
      timeout: { type: 'number', description: 'Seconds to wait for its runs; 0 looks once', default: 900 },
    },
  },
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const timeout = args.timeout === undefined ? 900 : Number(args.timeout)
    if (args.timeout === true || !Number.isFinite(timeout) || timeout < 0) throw usageError('--timeout is a number of seconds.', 'example: --timeout 900')
    if (args.audit !== undefined || args.period !== undefined) {
      const audit = text(args.audit), period = text(args.period)
      if (!audit || !period || args.audit === true || args.period === true) throw usageError('findings recheck --audit needs --period too.', 'example: --audit ACME_MC --period 2026-11 --statement R10')
      const params: Row = { audit, period }
      const statement = text(args.statement)
      if (statement && args.statement !== true) params.statement = statement
      const { ok: _ok, messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${AUDIT}.verify#AuditFindings`, params)
      return {
        ...rest,
        ...(Array.isArray(messages) && messages.length ? { messages } : {}),
        ...(rest.checkedSince === undefined ? {} : await recheckOutcome(ctx, { ...params, since: rest.checkedSince }, timeout)),
        next: `darpan report --audit ${audit}  (findings move as the runs finish)`,
      }
    }
    const id = findingId(args.id, 'findings recheck')
    const started = await ctx.session.call<Row>(`${AUDIT}.verify#AuditFinding`, { findingId: id })
    return {
      findingId: id,
      submitted: started.submitted === true,
      ...(started.checkedSince === undefined ? {} : await recheckOutcome(ctx, { findingId: id, since: started.checkedSince }, timeout)),
      next: `darpan findings show ${id}  (status.lastChecked moves when the re-check is done)`,
    }
  },
}

const auditProgress: Command = {
  name: 'audit progress',
  summary: 'audit progress [--audit <code>]         what the audit\'s checks are doing now',
  description:
    'The audit page\'s Run health while a play or the morning run is going: each routine with a run in progress or queued, the checks it feeds, its stage and progress, and whether it looks healthy, slow or stuck against its own last good run. Cheap enough to poll.',
  input: { type: 'object', properties: { audit: AUDIT_PROP } },
  tenant: 'required',
  async run(ctx, args) {
    const got = await ctx.session.call<Row>(`${AUDIT}.get#AuditProgress`, await auditParams(ctx, args))
    return got.progress ?? {}
  },
}

const auditSettings: Command = {
  name: 'audit settings',
  summary: 'audit settings [--audit <code>]         the audit\'s statements, checks and schedule',
  description:
    'How an audit is set up: its name, its daily schedule, and each statement with its checks and the run each check reads. Gives the statement ids for `findings by-order --statement` and the check codes for `audit extracts --check`. Read only; settings change in the Darpan app.',
  input: { type: 'object', properties: { audit: AUDIT_PROP } },
  tenant: 'required',
  async run(ctx, args) {
    const got = await ctx.session.call<Row>(`${AUDIT}.get#AuditSettings`, await auditParams(ctx, args))
    return got.settings ?? {}
  },
}

const auditExtracts: Command = {
  name: 'audit extracts',
  summary: 'audit extracts --check C --period P [--date D] [--system S]   what each system\'s read wrote for a check',
  description:
    'What each system\'s read wrote for one check on one morning: a row per system with how many records it read and its file. Add --system (NetSuite, OMS or Shopify, as the rows name it) for that file\'s content, as the audit page\'s extract download gives it. Empty when the check did not run that morning.',
  input: {
    type: 'object',
    properties: {
      audit: AUDIT_PROP,
      check: { type: 'string', description: 'Check code from `audit settings`, such as invoices-without-etail-id' },
      period: { type: 'string', description: 'The report period, e.g. 2026-10' },
      date: { type: 'string', description: 'The morning, YYYY-MM-DD; today in the tenant zone when left out' },
      system: { type: 'string', description: 'Return this system\'s file content' },
    },
    required: ['check', 'period'],
  },
  tenant: 'required',
  async run(ctx, args) {
    if (!text(args.check) || !text(args.period)) throw usageError('audit extracts needs --check and --period', 'run `darpan audit settings` for check codes; `darpan report` names the period')
    const params = await auditParams(ctx, args, { check: true, period: true, date: true })
    const got = await ctx.session.call<Row>(`${AUDIT}.get#AuditCheckExtracts`, params)
    const extracts = asRows(got.extracts)
    const system = text(args.system)
    if (!system) return { ...params, extracts }
    const extract = extracts.find((e) => String(e.system ?? '').toLowerCase() === system.toLowerCase())
    if (!extract || !text(extract.filePath)) {
      const kept = extracts.map((e) => e.system).filter(Boolean).join(', ') || 'none'
      throw new CliError(`No ${system} extract was kept for that check and morning (kept: ${kept}).`, EXIT.failed, 'leave out --system to see what was kept')
    }
    const filePath = String(extract.filePath)
    const file = await ctx.session.call<Row>(`${RECON}.get#GeneratedOutput`, { fileName: filePath, format: filePath.endsWith('.csv') ? 'csv' : 'json' })
    return { ...params, extract, content: file.outputFile }
  },
}

const monthExport: Command = {
  name: 'month export',
  summary: 'month export --month YYYY-MM [--audit <code>] [--state open]   a month\'s open findings',
  description:
    'Every open finding of one month as a single document, for a month-close review. Same as `findings list --all --period <month> --state open`.',
  input: {
    type: 'object',
    properties: {
      month: { type: 'string', description: 'YYYY-MM' },
      audit: { type: 'string', description: 'Audit code from `darpan audits`' },
      state: { type: 'string', description: 'open or fixed (comma list)', default: 'open' },
    },
    required: ['month'],
  },
  tenant: 'required',
  async run(ctx, args) {
    return listFindings(ctx.session, monthExportQuery(args), ctx.sleep)
  },
}

// ---------------------------------------------------------------------------------------------------------------
// Fresh read-only queries and tenant scripts (Task 11).
// ---------------------------------------------------------------------------------------------------------------

const QUERY_METHOD: Record<SystemKind['system'], { method: string; idParam: string }> = {
  NetSuite: { method: 'facade.NetSuiteQueryFacadeServices.run#NsSuiteQlAgentQuery', idParam: 'nsAuthConfigId' },
  'HotWax OMS': { method: 'facade.HotWaxOmsFacadeServices.run#OmsGraphqlAgentQuery', idParam: 'omsRestSourceConfigId' },
  Shopify: { method: 'facade.ShopifyFacadeServices.run#ShopifyGraphqlAgentQuery', idParam: 'shopifyAuthConfigId' },
}

/** A whole number from 0 with no leading zero (0 itself is fine), or undefined when the flag is absent. */
function nonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  if (args[key] === undefined) return undefined
  const raw = String(args[key])
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw usageError(`--${key} must be a whole number from 0 (no leading zero).`, `example: --${key} 0`)
  return Number(raw)
}

/** Standard input for a `-` value. On a terminal there is nothing to read and the read would wait forever. */
export function readStdinText(isTTY: boolean | undefined, read: () => string): string {
  if (isTTY) throw usageError('`-` reads standard input; pipe the query in.', 'example: cat query.sql | darpan query run --connection <id> --suiteql -')
  return read()
}

/** A text input given either as a file (CLI only) or inline, exactly one. The file must be a regular file outside the
 *  darpan config dir (its sign-in key lives there), and is size-checked before it is read. */
function textInput(ctx: Ctx, fileFlag: string, inlineFlag: string, args: Record<string, unknown>, maxChars: number, what: string): string | undefined {
  const file = args[fileFlag]
  const inline = args[inlineFlag]
  if (file !== undefined && inline !== undefined) throw usageError(`Give --${fileFlag} or --${inlineFlag}, not both.`, `use one of them for the ${what}`)
  if (file === undefined && inline === undefined) return undefined
  let value: string
  if (inline !== undefined) {
    value = typeof inline === 'string' ? inline : JSON.stringify(inline)
    if (inline === true || value === '') throw usageError(`--${inlineFlag} needs the ${what} text.`, `example: --${inlineFlag} '...'`)
  } else {
    const path = text(file)
    if (!path || file === true) throw usageError(`--${fileFlag} needs a file path.`, `example: --${fileFlag} ./file`)
    let real: string
    try {
      real = realpathSync(path)
      const root = realpathSync(ctx.dir)
      if (real === root || real.startsWith(root + sep)) throw usageError(`--${fileFlag}: that file is inside the Darpan config folder and cannot be sent.`, `use a file outside ${'the config folder'}`)
      const info = statSync(real)
      if (!info.isFile()) throw usageError(`--${fileFlag}: ${path} is not a regular file.`, 'point it at an ordinary file')
      if (info.size > maxChars * 4) throw usageError(`--${fileFlag}: ${path} is ${info.size.toLocaleString('en-US')} bytes; the ${what} is limited to ${maxChars.toLocaleString('en-US')} characters.`, 'use a smaller file')
      value = readFileSync(real, 'utf8')
    } catch (error) {
      if (error instanceof CliError) throw error
      throw usageError(`--${fileFlag}: cannot read ${path} (${(error as NodeJS.ErrnoException).code ?? 'error'}).`, `check the path given to --${fileFlag}`)
    }
  }
  if (value.length > maxChars) throw usageError(`The ${what} is ${value.length.toLocaleString('en-US')} characters; the limit is ${maxChars.toLocaleString('en-US')}.`, 'make it smaller')
  return value
}

const queryRun: Command = {
  name: 'query run',
  summary: 'query run --connection <id> (--suiteql <sql> | --graphql <doc> [--variables <json>]) [--limit N] [--offset N]   ask a system a fresh question (- reads the query from stdin)',
  description:
    'Asks one connection a fresh, read-only question right now, instead of reading a saved run. NetSuite takes --suiteql (a SELECT or WITH query); HotWax OMS and Shopify take --graphql (a GraphQL query, never a mutation) with optional --variables. Returns 200 rows by default and at most 2,000 (--limit, --offset to page); GraphQL answers over 5 MB are refused. Run `darpan describe <connectionId>` first to learn the record types and fields.',
  input: {
    type: 'object',
    properties: {
      connection: { type: 'string', description: 'A connectionId from `darpan systems`, or system:id (netsuite:, hotwax:, shopify:) when two systems share it' },
      suiteql: { type: 'string', description: 'NetSuite SuiteQL (SELECT or WITH)' },
      graphql: { type: 'string', description: 'GraphQL query for HotWax OMS or Shopify' },
      variables: { type: 'object', description: 'GraphQL variables as a JSON object' },
      limit: { type: 'integer', description: 'NetSuite rows to return, default 200, at most 2,000' },
      offset: { type: 'integer', description: 'NetSuite rows to skip, from 0 (use nextOffset from the last answer)' },
    },
    required: ['connection'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const id = text(args.connection)
    if (!id) throw usageError('query run needs --connection <id>.', 'run `darpan systems`')
    const hasSql = args.suiteql !== undefined
    const hasGql = args.graphql !== undefined
    if (hasSql === hasGql) throw usageError('Give exactly one of --suiteql or --graphql.', 'NetSuite takes --suiteql; HotWax OMS and Shopify take --graphql')
    const limit = positiveInt(args, 'limit')
    const offset = nonNegativeInt(args, 'offset')
    let variables: Record<string, unknown> | undefined
    if (args.variables !== undefined) {
      if (!hasGql) throw usageError('--variables goes with --graphql.', 'drop --variables for a SuiteQL query')
      if (args.variables === null || typeof args.variables !== 'object' || Array.isArray(args.variables)) throw usageError('--variables must be a JSON object.', `example: --variables '{"first":10}'`)
      variables = args.variables as Record<string, unknown>
    }
    if ((limit !== undefined || offset !== undefined) && !hasSql) throw usageError('--limit and --offset page SuiteQL results; GraphQL pages with its own cursors in --variables.', 'drop --limit and --offset')
    let query = String(hasSql ? args.suiteql : args.graphql)
    if (query === '-') query = readStdinText(process.stdin.isTTY, ctx.stdin ?? (() => readFileSync(0, 'utf8')))
    if (!query.trim() || query === 'true') throw usageError(`--${hasSql ? 'suiteql' : 'graphql'} needs the query text (or - for standard input).`, 'pass the query as the flag value')

    const { found, handle } = await resolveConnection(ctx, id)
    const sqlSystem = found.system === 'NetSuite'
    if (hasSql && !sqlSystem) throw usageError(`${found.system} connection ${handle} takes --graphql, not --suiteql.`, `darpan query run --connection ${handle} --graphql '<query>'`)
    if (hasGql && sqlSystem) throw usageError(`NetSuite connection ${handle} takes --suiteql, not --graphql.`, `darpan query run --connection ${handle} --suiteql '<SELECT ...>'`)

    const target = QUERY_METHOD[found.system]
    const params: Row = { [target.idParam]: found.connectionId }
    if (sqlSystem) {
      params.sql = query
      if (limit !== undefined) params.limit = limit
      if (offset !== undefined) params.offset = offset
    } else {
      params.document = query
      if (variables) params.variables = variables
    }
    // A REFUSED / TIMEOUT / ERROR / THROTTLED answer is an ok:false envelope; the session maps it to exit 5 / 4.
    const answer = await ctx.session.call<Row>(target.method, params)
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = answer
    return rest
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-BE-570: one-off reads of the data Darpan already holds. The server checks, limits and records every run.
// ---------------------------------------------------------------------------------------------------------------
const TENANT_SCRIPTS = 'facade.TenantScriptFacadeServices'
const DATA_ROWS = 200
const MAX_DATA_ROWS = 2_000
const MAX_DATA_SCRIPT = 100_000
const TOO_OLD = 'This Darpan server is too old for one-off runs.'
const TOO_OLD_NEXT = 'ask for the instance to be updated, or read this data in the Darpan app'

async function tenantScripts(ctx: Ctx, method: string, params: Row = {}): Promise<Row> {
  try {
    return await ctx.session.call<Row>(`${TENANT_SCRIPTS}.${method}`, params)
  } catch (error) {
    if (error instanceof CliError && (isUnknownMethod(error) || isFencedMethod(error))) {
      throw new CliError(`${error.message} ${TOO_OLD}`, error.exitCode, TOO_OLD_NEXT)
    }
    // every run here sends a read, which only a server that cannot run one without a script answers with this
    if (error instanceof CliError && /write a script, or choose a saved insight/i.test(error.message)) {
      throw new CliError(TOO_OLD, error.exitCode, TOO_OLD_NEXT)
    }
    throw error
  }
}

/** The answer held to limit rows a file and items of a data list: a server from before one-offs does not read maxRows. */
function atMost(limit: number, answer: Row): Row {
  const files = asRows(answer.files).map((file) => {
    const rows = asRows(file.rows)
    if (rows.length <= limit) return file
    return { ...file, rowCount: Math.max(Number(file.rowCount) || 0, rows.length), rows: rows.slice(0, limit), truncated: true }
  })
  const list = asRows(answer.data)
  if (list.length <= limit) return { ...answer, files }
  return { ...answer, files, data: list.slice(0, limit), dataCount: Math.max(Number(answer.dataCount) || 0, list.length), dataTruncated: true }
}

interface DataSource {
  from: string
  name: string
  /** null: Darpan keeps no field list for it; `darpan data <from>` reads the names from its records. */
  fields: string[] | null
  [extra: string]: unknown
}

async function dataSources(ctx: Ctx): Promise<DataSource[]> {
  const catalog = await tenantScripts(ctx, 'get#TenantQueryCatalog')
  const kept = asRows(catalog.datasets).map((d): DataSource => ({
    from: `kept:${d.datasetId}`, name: `${d.system ?? 'Kept copy'}${d.idField ? `, keyed by ${d.idField}` : ''} (${d.datasetId})`, fields: (d.fields as string[] | null) ?? null,
    records: d.recordCount, lastDaysField: d.windowField,
  }))
  const saved = asRows(catalog.savedRuns).map((r): DataSource => ({ from: `run:${r.savedRunId}`, name: String(r.runName ?? r.savedRunId), fields: null }))
  const found = asRows(catalog.audits).flatMap((a): DataSource[] => {
    const name = String(a.auditName ?? a.auditCode ?? a.auditId)
    const report = (a.reportFields ?? {}) as Record<string, string[]>
    return [
      { from: `findings:${a.auditId}`, name: `${name}: findings`, fields: (a.fields as string[] | null) ?? null, lastDaysField: 'firstFoundDate', note: 'open findings only; --read with includeClosed: true adds closed ones' },
      ...REPORT_PARTS.map((part): DataSource => ({ from: `report:${a.auditId}/${part}`, name: `${name}: latest report, ${part}`, fields: report[part] ?? null })),
    ]
  })
  return [...kept, ...saved, ...found]
}

const data: Command = {
  name: 'data',
  summary: 'data [<from>]                           what Darpan already holds, and the fields of one source',
  description:
    'Lists the data Darpan already holds that `data query` can read: kept copies of system reads, saved run results, audit findings and audit reports, each with the from value to pass back and its fields. Give one from value to see its field names; where fields is null in the list, that asks Darpan to read them from the records, which needs edit access. No client system is called.',
  input: { type: 'object', properties: { from: { type: 'string', description: 'A from value from the list, e.g. kept:DS_1' } } },
  tenant: 'required',
  positional: ['from'],
  strict: true,
  async run(ctx, args) {
    const from = text(args.from)
    if (from !== undefined) parseFrom(from)
    const sources = await dataSources(ctx)
    if (from === undefined) {
      return {
        sources: sources.map((s) => (s.fields === null ? { ...s, next: `run \`darpan data ${s.from}\` for its field names` } : s)),
        next: 'pick a source, then run `darpan data query --from <from> --fields <a,b>`',
      }
    }
    const source = sources.find((s) => s.from === from)
    if (!source) throw usageError(`"${from}" is not data Darpan holds for this tenant.`, 'run `darpan data` and pass back one of its from values')
    const next = `run \`darpan data query --from ${from} --fields <a,b>\``
    if (source.fields !== null) return { ...source, next }
    const read = parseFrom(from)
    const got = await tenantScripts(ctx, 'get#TenantQuerySourceFields', { source: read.source, sourceId: read.datasetId ?? read.savedRunId })
    return { ...source, fields: got.fields ?? [], recordsRead: got.recordsRead, next }
  },
}

/** What to do about a run that answered an error; BUSY and THROTTLED are waits and are handled apart. */
function dataRunNext(kind: string): string {
  if (kind === 'REFUSED') return 'change the read as the message says; `darpan data` lists the sources and their fields'
  if (kind === 'NOT_RECORDED') return 'run the same command again in a moment'
  if (['MEMORY', 'INPUT', 'READ_TOO_LARGE', 'TIME', 'UNITS'].includes(kind)) return 'pick fewer --fields, or narrow the data with --where or --last-days'
  return 'read the error, change the read or the script, and run it again'
}

const dataQuery: Command = {
  name: 'data query',
  summary: 'data query --from <from> --fields <a,b> [--where <conditions>] [--last-days N] [--limit N]   read data Darpan already holds',
  description:
    'Reads the data Darpan already holds (run `darpan data` for the from values and field names) and answers the rows now; no client system is called, so use `query run` to ask NetSuite, HotWax OMS or Shopify something fresh. Give --fields for rows, or --group-by and --measures for totals. A file answers 200 rows by default and at most 2,000 (--limit); rowCount still says how many there were. A full 20,000 row read fits at most 18 fields. Needs edit access; one person may make 60 runs an hour in a tenant, refused and failed ones included, and each run is recorded. --script shapes the answer. ' + SCRIPT_HELP,
  input: {
    type: 'object',
    properties: {
      from: { type: 'string', description: 'kept:<datasetId>, run:<savedRunId>, findings:<auditId> or report:<auditId>/<run|statements|findings>' },
      fields: { type: 'string', description: 'Field names, comma separated' },
      where: { type: 'string', description: '"<field> <operator> [value]" joined by ";". Operators: equals, not-equals, less, greater, less-equals, greater-equals, in, not-in, between, like, not-like, is-null, is-not-null; in, not-in and between take values split by commas. Write values without quotes (use --read for a value that really has them). like needs % and is case-sensitive' },
      groupBy: { type: 'string', description: 'Fields to group by, comma separated' },
      measures: { type: 'string', description: 'Totals, comma separated: count, sum:qty, min:f, max:total=biggest, avg:f' },
      orderBy: { type: 'string', description: 'Fields to sort by, comma separated; lead with - for largest first. With --group-by or --measures, only the group-by fields and the measures\' names' },
      lastDays: { type: 'integer', description: 'Only the last N days, on the source\'s own date (kept copies and findings)' },
      limit: { type: 'integer', description: 'Rows a file to answer, default 200, at most 2,000' },
      script: { type: 'string', description: 'A JEXL script over input.rows that shapes the answer; without one the rows come back as they are read' },
      scriptFile: { type: 'string', description: 'A file holding the script (command line only)' },
      read: { type: 'object', description: 'The whole read as JSON, {"inputs":[...]}, instead of every flag but --limit and --script or --script-file' },
    },
  },
  tenant: 'required',
  cliOnly: ['scriptFile'],
  strict: true,
  async run(ctx, args) {
    const limit = positiveInt(args, 'limit') ?? DATA_ROWS
    if (limit > MAX_DATA_ROWS) throw usageError(`--limit is at most ${MAX_DATA_ROWS.toLocaleString('en-US')}.`, 'narrow the data with --where, or total it with --group-by and --measures')
    const script = textInput(ctx, 'script-file', 'script', { 'script-file': args.scriptFile, script: args.script }, MAX_DATA_SCRIPT, 'script')
    let read = buildRead(args)
    // A window names the source's own date; only a kept copy's differs from one dataset to the next.
    const input = asRows(read.inputs)[0]
    if (args.read === undefined && input?.window && input.source === 'dataset') {
      const catalog = await tenantScripts(ctx, 'get#TenantQueryCatalog')
      read = buildRead(args, text(asRows(catalog.datasets).find((d) => d.datasetId === input.datasetId)?.windowField))
    }
    const params: Row = { readSpecJson: JSON.stringify(read), maxRows: limit }
    if (script !== undefined) params.scriptBody = script
    const answer = atMost(limit, ((await tenantScripts(ctx, 'run#TenantQuery', params)).result ?? {}) as Row)

    const error = answer.error as Row | null | undefined
    if (error) {
      const kind = String(error.kind ?? 'ERROR')
      const message = String(error.message ?? 'Darpan could not run this.')
      if (kind === 'BUSY' || kind === 'THROTTLED') {
        const retryAfterSeconds = Number(error.retryAfterSeconds) || 30
        throw new CliError(message, EXIT.throttled, `retry in ${retryAfterSeconds} seconds`, false, { code: text(error.code) ?? kind, retryAfterSeconds })
      }
      throw new CliError(message, EXIT.failed, dataRunNext(kind), false, { code: text(error.code) ?? kind, ...(text(error.field) ? { field: String(error.field) } : {}) })
    }
    // ok can be true beside a sentence saying why the answer is no good: a failure for the person.
    if (text(answer.invalid)) throw new CliError(String(answer.invalid), EXIT.failed, 'leave out or change the field the message names, and run it again')
    if (answer.ok !== true) throw new CliError('Darpan could not run this.', EXIT.failed, dataRunNext('ERROR'))

    // Over MCP only the JSON is read, so what was empty or cut is said in it, and on stderr for the terminal.
    // Every server that knows one-offs answers notes, empty ones too.
    const notes = ((answer.notes ?? [TOO_OLD]) as unknown[]).map(String)
    if (answer.nothing === true) notes.push('The run returned nothing; widen the read or change the script.')
    for (const file of asRows(answer.files)) {
      if (file.truncated) notes.push(`${file.name}: ${asRows(file.rows).length} of ${file.rowCount} rows shown; raise --limit (at most 2,000) or narrow the data with --where.`)
    }
    if (answer.dataTruncated) notes.push(`data: ${asRows(answer.data).length} of ${answer.dataCount} items shown; raise --limit (at most 2,000) or narrow the data with --where.`)
    for (const note of notes) log(ctx, note)
    const out: Row = { ...answer, notes, nothing: answer.nothing === true || undefined, dataTruncated: answer.dataTruncated === true || undefined }
    const empty = (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'object' && Object.keys(value).length === 0)
    const kept = ['summary', 'files', 'data', 'dataCount', 'dataTruncated', 'nothing', 'notes', 'logs', 'readText']
    return Object.fromEntries(kept.filter((key) => !empty(out[key])).map((key) => [key, out[key]]))
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-CLI-007 (Aditi 2026-11-21): a run's conclusion tree, its tenant codes, and an automation synced with its run.
// Both writers preview by default and write only with --yes; the server checks tenant write access either way.
// ---------------------------------------------------------------------------------------------------------------
const CONCLUSIONS = 'facade.RunConclusionFacadeServices'
const MAX_TREE = 500_000
/** The node fields save#RunConclusions reads; `label` is the code's name, shown by `show`, never sent back. */
const NODE_FIELDS = ['key', 'parent', 'conclusion', 'bucket', 'question', 'fix', 'outcome', 'engine', 'suggestedFilterJson', 'owner',
  'fixedWhen', 'fixWhere', 'fixOwner', 'headline', 'facts', 'carry', 'conditions'] as const
const CONDITION_FIELDS = ['subject', 'presence', 'keyScope', 'quantifier', 'field', 'operator', 'values', 'checkLabel'] as const

const savedRunIdOf = (value: unknown, command: string): string => {
  const id = text(value)
  if (!id || value === true) throw usageError(`${command} needs a savedRunId.`, 'run `darpan runs`, or `darpan audit settings` for a check\'s run')
  return id
}

const pick = (row: Row, fields: readonly string[]): Row => Object.fromEntries(fields.filter((f) => row[f] !== undefined).map((f) => [f, row[f]]))

/** A node as save#RunConclusions takes it, so `show` output saves back unchanged. The save keeps a fix-owed node's
 *  outcome blank; FIX, the word proposals use for it, is sent as blank (DAR-BE-513). */
function nodeForSave(node: Row): Row {
  const out = pick(node, NODE_FIELDS)
  if (out.outcome === 'FIX') out.outcome = null
  out.conditions = asRows(node.conditions).map((c) => pick(c, CONDITION_FIELDS))
  return out
}

/** What a saved tree would change, node by node, keyed by `key`. */
export function treeChanges(before: Row[], after: Row[]): { added: Row[]; removed: Row[]; changed: Row[]; unchanged: number } {
  const keyOf = (n: Row) => String(n.key ?? '')
  const old = new Map(before.map((n) => [keyOf(n), nodeForSave(n)]))
  const now = new Map(after.map((n) => [keyOf(n), nodeForSave(n)]))
  const added: Row[] = []
  const changed: Row[] = []
  let unchanged = 0
  for (const [key, node] of now) {
    const prior = old.get(key)
    if (!prior) { added.push(node); continue }
    const fields = [...new Set([...Object.keys(prior), ...Object.keys(node)])].filter((f) => JSON.stringify(prior[f] ?? null) !== JSON.stringify(node[f] ?? null))
    if (fields.length === 0) unchanged += 1
    else changed.push({ key, fields: Object.fromEntries(fields.map((f) => [f, { from: prior[f] ?? null, to: node[f] ?? null }])) })
  }
  const removed = [...old.entries()].filter(([key]) => !now.has(key)).map(([, node]) => node)
  return { added, removed, changed, unchanged }
}

async function readTree(ctx: Ctx, savedRunId: string): Promise<Row> {
  const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CONCLUSIONS}.get#RunConclusions`, { savedRunId })
  return rest
}

/** DRP-258: the save's own checks, nothing written. A tree it would refuse throws in its words; false when this Darpan is too old to check. */
async function checkTree(ctx: Ctx, savedRunId: string, conclusions: Row[]): Promise<boolean> {
  try {
    await ctx.session.call<Row>(`${CONCLUSIONS}.validate#RunConclusions`, { savedRunId, conclusions })
    return true
  } catch (error) {
    if (isUnknownMethod(error) || isFencedMethod(error)) return false
    throw error
  }
}

const conclusionsShow: Command = {
  name: 'conclusions show',
  summary: 'conclusions show <savedRunId>          a run\'s conclusion tree, in the shape `conclusions save` takes',
  description:
    'A run\'s conclusion tree in order: each node\'s key, parent, cause code and its label, bucket, fix text, outcome (EXPECTED, HIDE, or blank: fix owed, the finding stays open), owner (on an EXPECTED node, the checkCode of the check that reports its rows) and conditions, plus the run\'s lookups, the tenant\'s cause catalog and the condition vocabulary (buckets, operators, presence, key scopes, quantifiers). Save the `conclusions` list to a file, edit it, and give it to `conclusions save`. Read only.',
  input: { type: 'object', properties: { savedRunId: { type: 'string', description: 'The run, e.g. RS_100515; `darpan audit settings` names each check\'s run' } }, required: ['savedRunId'] },
  tenant: 'required',
  positional: ['savedRunId'],
  async run(ctx, args) {
    const savedRunId = savedRunIdOf(args.savedRunId, 'conclusions show')
    const got = await readTree(ctx, savedRunId)
    return (got.conclusions ?? got) as Row
  },
}

const conclusionsSave: Command = {
  name: 'conclusions save',
  summary: 'conclusions save <savedRunId> (--file <json> | --tree <json>) [--yes]   replace a run\'s conclusion tree',
  description:
    'Replaces a run\'s whole conclusion tree with the one given: the `conclusions` list from `conclusions show` (or that whole document), edited. Without --yes it only answers what would change, node by node (added, removed, changed fields), and fails in the words of the save when the save would refuse the tree (checked: false when this Darpan is too old to say); with --yes it saves. A node keeps its outcome, engine and suggested filter when it leaves them out (same key, same cause); outcome FIX is saved as blank (fix owed). Lookups and the Unexplained setting are left as they are. An empty tree is refused: clear a tree in the app. Changes are read by the next run; no sync is needed. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      savedRunId: { type: 'string', description: 'The run, e.g. RS_100515' },
      file: { type: 'string', description: 'Path of a JSON file holding the tree (CLI only)' },
      tree: { type: 'string', description: 'The tree as JSON text: a list of nodes, or an object with a conclusions list' },
      yes: { type: 'boolean', description: 'Save it; without this only the changes are answered' },
    },
    required: ['savedRunId'],
  },
  tenant: 'required',
  positional: ['savedRunId'],
  cliOnly: ['file'],
  async run(ctx, args) {
    const savedRunId = savedRunIdOf(args.savedRunId, 'conclusions save')
    const raw = textInput(ctx, 'file', 'tree', args, MAX_TREE, 'conclusion tree')
    if (raw === undefined) throw usageError('conclusions save needs --file <json> or --tree <json>.', `start from: darpan conclusions show ${savedRunId} > tree.json`)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw usageError('The tree is not valid JSON.', `start from: darpan conclusions show ${savedRunId}`)
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as Row)?.conclusions) ? (parsed as Row).conclusions : null
    if (!Array.isArray(list)) throw usageError('The tree must be a list of nodes, or an object with a conclusions list.', `start from: darpan conclusions show ${savedRunId}`)
    if (list.length === 0) throw usageError('An empty tree would clear every cause of the run; that is done in the app, not here.', 'give the nodes to keep')
    const nodes = (list as unknown[]).map((n, i) => {
      if (!n || typeof n !== 'object' || Array.isArray(n)) throw usageError(`Node ${i + 1} is not an object.`, 'each node is {key, parent, conclusion, ...}')
      return nodeForSave(n as Row)
    })
    const before = asRows(((await readTree(ctx, savedRunId)).conclusions as Row | undefined)?.conclusions)
    const changes = treeChanges(before, nodes)
    if (changes.added.length + changes.removed.length + changes.changed.length === 0) return { savedRunId, saved: false, note: 'Nothing would change.', ...changes }
    if (args.yes !== true) {
      const checked = await checkTree(ctx, savedRunId, nodes)
      return { savedRunId, saved: false, preview: true, checked, ...(checked ? {} : { note: 'This Darpan is too old to check the tree before saving it; the save may still refuse it.' }), ...changes, next: 'run it again with --yes to save' }
    }
    await ctx.session.call<Row>(`${CONCLUSIONS}.save#RunConclusions`, { savedRunId, conclusions: nodes })
    return { savedRunId, saved: true, ...changes, next: `darpan conclusions show ${savedRunId}` }
  },
}

const conclusionsCode: Command = {
  name: 'conclusions code',
  summary: 'conclusions code --label <text>         make a cause code of the tenant\'s own',
  description:
    'Makes a cause code for the tenant, named by its label, for a new node in `conclusions save` (its `conclusion`). Refused when the tenant\'s catalog already has the label; `conclusions show` lists the catalog. Needs editor or admin.',
  input: { type: 'object', properties: { label: { type: 'string', description: 'The cause as the audit shows it, e.g. "Sold in store; NetSuite has no stock at that store"' } }, required: ['label'] },
  tenant: 'required',
  async run(ctx, args) {
    const label = text(args.label)
    if (!label || args.label === true) throw usageError('conclusions code needs --label <text>.', 'example: --label "Backordered at the store"')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CONCLUSIONS}.create#RunConclusionCode`, { label })
    return rest
  },
}

const FILTER_KEYS = ['fieldExpression', 'operator', 'values'] as const
const filtersOf = (value: unknown) => asRows(value).map((f) => pick(f, FILTER_KEYS))

const automationSync: Command = {
  name: 'automation sync',
  summary: 'automation sync <automationId> [--yes]  copy a run\'s sources and filters onto its routine',
  description:
    'A routine keeps its own copy of its run\'s sources and exclusion filters, so a run edit (or a config transfer) does not reach the scheduled or audit run until the routine is synced. Without --yes it answers whether the routine is in sync, which parts would change, and both sides\' filters (the routine\'s and the run\'s), so a filter the run has lost is seen before it is overwritten; with --yes it syncs. Name, schedule, window and chat space are kept. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      automationId: { type: 'string', description: 'The routine, e.g. 100513; `darpan call facade.ReconciliationFacadeServices.list#Automations` lists them' },
      yes: { type: 'boolean', description: 'Sync it; without this only the comparison is answered' },
    },
    required: ['automationId'],
  },
  tenant: 'required',
  positional: ['automationId'],
  async run(ctx, args) {
    const automationId = text(args.automationId)
    if (!automationId || args.automationId === true) throw usageError('automation sync needs an automationId.', 'list them with `darpan call facade.ReconciliationFacadeServices.list#Automations`')
    const got = await ctx.session.call<Row>(`${RECON}.get#Automation`, { automationId })
    const automation = (got.automation ?? {}) as Row
    const status = (got.syncStatus ?? automation.syncStatus ?? {}) as Row
    const run = (automation.savedRun ?? {}) as Row
    const sources = asRows(automation.sources)
    const filters = ['FILE_1', 'FILE_2'].map((side, i) => ({
      side,
      automation: filtersOf(sources.find((s) => s.fileSide === side)?.excludeFilters ?? sources[i]?.excludeFilters),
      run: filtersOf(run[`file${i + 1}ExcludeFilters`]),
    })).filter((f) => f.automation.length > 0 || f.run.length > 0)
    const summary = {
      automationId,
      name: text(automation.automationName),
      savedRunId: text(automation.savedRunId) ?? text(run.savedRunId),
      inSync: status.inSync === true,
      changedFields: Array.isArray(status.changedFields) ? status.changedFields : [],
      filters,
    }
    if (status.savedRunMissing === true) throw new CliError('This routine\'s saved run is no longer available, so it cannot be synced.', EXIT.failed, 'fix the routine in the app')
    if (summary.inSync) return { ...summary, synced: false, note: 'Already in sync with its run.' }
    if (args.yes !== true) return { ...summary, synced: false, preview: true, next: 'check each side\'s filters, then run it again with --yes' }
    const synced = await ctx.session.call<Row>(`${RECON}.sync#Automation`, { automationId })
    return { ...summary, synced: true, changedFields: synced.changedFields ?? summary.changedFields }
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-CLI-008: config history restore. The server applies exactly the plan a preview answered (by its planHash), so the
// command previews first and restores that plan only with --yes; a config that changed in between is refused as stale.
// ---------------------------------------------------------------------------------------------------------------
const TENANT_CONFIG = 'facade.TenantConfigFacadeServices'

const configRestore: Command = {
  name: 'config restore',
  summary: 'config restore <versionId> [--yes --plan <planHash>]  put the tenant\'s config back to an earlier version',
  description:
    'Puts the active tenant\'s config back to one of its earlier versions (Settings > Config history in the app; `darpan call facade.TenantConfigFacadeServices.get#TenantConfigVersions` lists them). Without --yes it answers what the restore would do, line by line (create, update, unchanged, switched off), and the plan\'s planHash. Show the person that plan; with --yes --plan <planHash> it restores exactly that plan, keeping the current config as a version first so the restore itself can be undone. If the config changed since that preview, the server refuses and nothing is written: preview again. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      versionId: { type: 'string', description: 'The configVersionId to restore' },
      yes: { type: 'boolean', description: 'Restore it; without this only the plan is answered' },
      plan: { type: 'string', description: 'The planHash the preview answered: the plan the person saw (required with --yes)' },
    },
    required: ['versionId'],
  },
  tenant: 'required',
  positional: ['versionId'],
  async run(ctx, args) {
    const id = text(args.versionId)
    if (!id || args.versionId === true) throw usageError('config restore needs a version id.', `list them with \`darpan call ${TENANT_CONFIG}.get#TenantConfigVersions\``)
    if (args.yes === true) {
      // Review Important 1: restore the plan the person saw, never a fresh preview taken at the moment of "yes".
      const planHash = text(args.plan)
      if (!planHash || args.plan === true) throw usageError('config restore --yes needs --plan <planHash> from its preview.', `run \`darpan config restore ${id}\` first and show the person the plan`)
      const restored = await ctx.session.call<Row>(`${TENANT_CONFIG}.restore#TenantConfigVersion`, { id, planHash })
      return { versionId: id, restored: restored.restored === true, before: restored.before, after: restored.after, plan: restored.plan }
    }
    const previewed = await ctx.session.call<Row>(`${TENANT_CONFIG}.preview#TenantConfigRestore`, { id })
    const blocking = asRows((previewed.plan as Row | undefined)?.blocking).map((b) => String(b.message ?? ''))
    // Review minor: the server refuses a plan with blocking items, so say what blocks it instead of offering --yes.
    if (blocking.length) return { versionId: id, preview: true, restored: false, blocked: true, blocking, version: previewed.version, plan: previewed.plan,
      next: 'this version cannot be restored until these are fixed in the app; then preview again' }
    return { versionId: id, preview: true, restored: false, version: previewed.version, plan: previewed.plan, planHash: previewed.planHash,
      next: `show the person this plan, then run it again with --yes --plan ${String(previewed.planHash)} to restore exactly it` }
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-CLI-008 part 2: a person explains a finding or marks a cause expected through their own AI. Every cause command only
// drafts a proposal (planned and backtested on the server against the last run); `change apply` makes it, with --yes and
// the planHash the person saw, naming back any value the server could not trace to the person's words or the finding.
// ---------------------------------------------------------------------------------------------------------------
const CHANGE = 'facade.AgentChangeFacadeServices'
const WORDS_PROP = { type: 'string', description: 'What the person said, verbatim (never your summary): the proposal\'s values are checked against these words' } as const
const FINDING_PROP = { type: 'string', description: 'The finding being explained, e.g. F-20790: its record key and codes vouch for values too' } as const
const REASON_PROP = { type: 'string', description: 'Why, in a sentence (optional)' } as const

function proposalCommon(args: Record<string, unknown>, command: string): Row {
  const words = text(args.words)
  if (!words || args.words === true) throw usageError(`${command} needs --words: what the person said, verbatim.`, 'example: --words "not paid yet, the OPP is missing"')
  const out: Row = { personWords: words }
  const finding = text(args.finding)
  if (finding && args.finding !== true) out.findingId = finding
  const reason = text(args.reason)
  if (reason && args.reason !== true) out.reasonText = reason
  return out
}

async function propose(ctx: Ctx, kind: string, target: Row, after: Row, common: Row) {
  const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.propose#AuditChange`, { kind, target, after, ...common })
  return { ...rest, next: `darpan change show ${String(rest.proposalId)}  — show the person the before and after, how many findings move, and any unconfirmed values; apply only on their yes` }
}

const required = (args: Record<string, unknown>, key: string, command: string, example: string): string => {
  const value = text(args[key])
  if (!value || args[key] === true) throw usageError(`${command} needs --${key}.`, example)
  return value
}

/** "field OPERATOR [value]" joined by ";" — the operator is upper-case, the value is the rest (IN/NOT_IN: commas). */
export function parseConditions(raw: unknown): Row[] {
  if (raw === undefined) return []
  const parts = raw === true ? [] : String(raw).split(';').map((part) => part.trim()).filter(Boolean)
  if (!parts.length) throw usageError('--when is empty.', 'give at least one "<field> <OPERATOR> [value]", or leave --when out for a cause with no conditions')
  return parts.map((part) => {
    const m = /^(\S+)\s+([A-Z][A-Z_]*)(?:\s+(.+))?$/.exec(part)
    if (!m) throw usageError(`Cannot read the condition "${part}".`, 'write each as "<field> <OPERATOR> [value]", e.g. "paymentStatus IN NOT_PAID,PENDING"; join several with ";"')
    const condition: Row = { fieldExpression: m[1], operator: m[2] }
    if (m[3] !== undefined && m[3].trim()) condition.checkValue = m[3].trim()
    return condition
  })
}

const csv = (value: unknown): string[] => (text(value) ?? '').split(',').map((v) => v.trim()).filter(Boolean)

/** --confirm: a JSON list (for values with commas or spaces) or a comma-separated list. */
function confirmList(value: unknown): string[] {
  const raw = text(value)
  if (!raw || value === true) return []
  if (raw.trim().startsWith('[')) {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw usageError('--confirm is not a valid JSON list.', 'example: --confirm \'["NOT PAID","A,B"]\'') }
    if (!Array.isArray(parsed)) throw usageError('--confirm must be a list.', 'example: --confirm \'["M1","M2"]\'')
    return parsed.map(String)
  }
  return csv(raw)
}

/** The --confirm argument to suggest, shell-quoted; a JSON list when a value holds a comma, a space or a quote. */
function confirmArg(values: string[]): string {
  const plain = values.every((v) => /^[^,\s'"]+$/.test(v))
  const body = plain ? values.join(',') : JSON.stringify(values)
  return `--confirm '${body.replace(/'/g, "'\\''")}'`
}

const OUTCOMES = ['EXPECTED', 'HIDE', 'FIX']

const causeAdd: Command = {
  name: 'cause add',
  summary: 'cause add --run <savedRunId> --code <code> --when "<field> <OP> [value]" --words "..."  propose a new cause',
  description:
    'Proposes a cause on a run: when its conditions hold, a finding gets this cause (its conclusion code; make a new one with `conclusions code --label`). --when takes "<field> <OPERATOR> [value]", several joined by ";". The server plans it and backtests it against the last run, so `change show` says how many findings would move under it. Nothing changes until `change apply`. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'The savedRunId the finding\'s check reads (findings show: run.savedRunId)' },
      code: { type: 'string', description: 'The cause\'s conclusion code, e.g. CONC_100486' },
      when: { type: 'string', description: 'Conditions: "<field> <OPERATOR> [value]", several joined by ";"' },
      parent: { type: 'string', description: 'A parent cause code, when this refines one' },
      bucket: { type: 'string', description: 'The bucket the cause applies to (optional)' },
      fix: { type: 'string', description: 'What to do about it, as the audit shows it (optional)' },
      outcome: { type: 'string', description: 'EXPECTED, HIDE or FIX: what the audit does with rows of this cause (a new node needs one)' },
      words: WORDS_PROP, finding: FINDING_PROP, reason: REASON_PROP,
    },
    required: ['run', 'code', 'words'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const run = required(args, 'run', 'cause add', 'example: --run RS_100515')
    const code = required(args, 'code', 'cause add', 'make one with `darpan conclusions code --label "..."`')
    const conditions = parseConditions(args.when)
    const common = proposalCommon(args, 'cause add')
    const row: Row = { conclusionCode: code }
    for (const [key, field] of [['parent', 'parentConclusionCode'], ['bucket', 'bucket'], ['fix', 'fixActionTemplate']] as const) {
      const value = text(args[key])
      if (value && args[key] !== true) row[field] = value
    }
    const outcome = text(args.outcome)
    if (outcome !== undefined) {
      if (!OUTCOMES.includes(outcome)) throw usageError('--outcome is EXPECTED, HIDE or FIX.', 'example: --outcome HIDE')
      row.outcome = outcome
    }
    if (conditions.length) row.conditions = conditions
    return propose(ctx, 'CONCLUSION_ROWS', { savedRunId: run }, { rows: [row] }, common)
  },
}

const causeExpect: Command = {
  name: 'cause expect',
  summary: 'cause expect --audit <auditId> --check <checkCode> --codes <c1,c2> --words "..."  propose causes as expected',
  description:
    'Proposes marking causes (conclusion codes the check\'s run concludes) as expected: no statement counts a finding of an expected cause, so they leave the list. `change show` says which statements stop counting it and how many open findings close. Nothing changes until `change apply`. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      audit: { type: 'string', description: 'The audit\'s id, e.g. ACME_MC' },
      check: { type: 'string', description: 'The check\'s code (audit settings)' },
      codes: { type: 'string', description: 'Conclusion codes, comma-separated' },
      words: WORDS_PROP, finding: FINDING_PROP, reason: REASON_PROP,
    },
    required: ['audit', 'check', 'codes', 'words'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const auditId = required(args, 'audit', 'cause expect', 'example: --audit ACME_MC')
    const checkCode = required(args, 'check', 'cause expect', 'see `darpan audit settings`')
    const codes = csv(args.codes)
    if (!codes.length) throw usageError('cause expect needs --codes.', 'example: --codes CONC_100486')
    return propose(ctx, 'EXPECTED_CAUSES', { auditId, checkCode }, { expectedCodes: codes }, proposalCommon(args, 'cause expect'))
  },
}

const causePropose: Command = {
  name: 'cause propose',
  summary: 'cause propose --kind <KIND> --target <json> --after <json> --words "..."  propose any other audit change',
  description:
    'Proposes any audit change the in-app agent can: EXCLUSION_FILTER, STATEMENT_NARROWING, EXPECTED_CAUSES, FIX_TEXT, CONCLUSION_ROWS, AUDIT_SETTINGS, ADD_STATEMENT, ADD_CHECK, STATEMENT_EDIT or REASON_PRIORITY, with that kind\'s target and after. Prefer `cause add` and `cause expect`. Nothing changes until `change apply`. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      kind: { type: 'string', description: 'The change kind' },
      target: { type: 'object', description: 'What it changes, e.g. {"savedRunId":"RS_1","fileSide":"FILE_1"}' },
      after: { type: 'object', description: 'The new value, e.g. {"filterValues":["M1"]}' },
      words: WORDS_PROP, finding: FINDING_PROP, reason: REASON_PROP,
    },
    required: ['kind', 'target', 'after', 'words'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const kind = required(args, 'kind', 'cause propose', 'example: --kind FIX_TEXT')
    const isMap = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)
    if (!isMap(args.target) || !isMap(args.after)) throw usageError('cause propose needs --target and --after as JSON objects.', 'example: --target \'{"savedRunId":"RS_1"}\' --after \'{"rows":[...]}\'')
    return propose(ctx, kind, args.target as Row, args.after as Row, proposalCommon(args, 'cause propose'))
  },
}

const PROPOSAL_ID = { type: 'object', properties: { id: { type: 'string', description: 'A proposalId (change list)' } }, required: ['id'] } as const satisfies JsonSchemaObject
const proposalIdOf = (value: unknown, command: string): string => {
  const id = text(value)
  if (!id || value === true) throw usageError(`${command} needs a proposal id.`, 'see `darpan change list`')
  return id
}

const changeList: Command = {
  name: 'change list',
  summary: 'change list [--status S] [--origin O]  the tenant\'s audit change proposals',
  description: 'Audit change proposals, newest first (at most 100): --status OPEN (drafted, planned, stale, invalid) or one status, --origin PERSON (made through the CLI) or AGENT (the in-app agent).',
  input: { type: 'object', properties: { status: { type: 'string', description: 'OPEN, DRAFT, PLANNED, APPLIED, REJECTED, REVERTED, STALE or INVALID' }, origin: { type: 'string', description: 'PERSON or AGENT' } } },
  tenant: 'required',
  async run(ctx, args) {
    const params: Row = {}
    for (const key of ['status', 'origin']) { const v = text(args[key]); if (v && args[key] !== true) params[key] = v }
    const got = await ctx.session.call<Row>(`${CHANGE}.list#AuditChangeProposals`, params)
    return { proposals: got.proposals ?? [] }
  },
}

const changeShow: Command = {
  name: 'change show',
  summary: 'change show <id>                        a proposal: before, after, findings moved, unconfirmed values',
  description: 'One proposal as the person reviews it: before and after, the backtest against the last run (how many findings move), values not traced to the person\'s words or the finding (unconfirmedIds), and the planHash `change apply` needs.',
  input: PROPOSAL_ID,
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const id = proposalIdOf(args.id, 'change show')
    const got = await ctx.session.call<Row>(`${CHANGE}.get#AuditChangeProposal`, { proposalId: id })
    const proposal = (got.proposal ?? {}) as Row
    const unconfirmed = Array.isArray(proposal.unconfirmedIds) ? (proposal.unconfirmedIds as unknown[]).map(String) : []
    let next: string
    if (['STALE', 'INVALID', 'DRAFT'].includes(String(proposal.status))) {
      next = `${String(proposal.statusMessage ?? `status ${String(proposal.status)}`)} Re-plan it against the current config: darpan change plan ${id}`
    } else if (proposal.status !== 'PLANNED' || !proposal.planHash) {
      next = `status ${String(proposal.status)}: nothing to apply`
    } else if (unconfirmed.length && proposal.origin === 'AGENT') {
      next = 'the in-app agent made this proposal; its unconfirmed values are confirmed in its agent conversation in the app'
    } else {
      const confirm = unconfirmed.length ? ` ${confirmArg(unconfirmed)}` : ''
      next = `on the person's yes: darpan change apply ${id} --yes --plan ${String(proposal.planHash)}${confirm}${unconfirmed.length ? '  (only after they have seen those values)' : ''}`
    }
    return { proposal, next }
  },
}

const changePlan: Command = {
  name: 'change plan',
  summary: 'change plan <id>                        re-plan a stale or invalid proposal against the current config',
  description: 'Plans an open proposal again against the config as it is now (checked by its real save, rolled back) and backtests it, for one that went stale because the config changed or an old planHash was used. Then show it again. Needs editor or admin.',
  input: PROPOSAL_ID,
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const id = proposalIdOf(args.id, 'change plan')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.plan#AuditChange`, { proposalId: id })
    return { proposalId: id, ...rest, next: `darpan change show ${id}  — show the person the new plan before applying` }
  },
}

const changeApply: Command = {
  name: 'change apply',
  summary: 'change apply <id> --yes --plan <hash> [--confirm v1,v2]  make a proposal (a config version you can revert)',
  description:
    'Makes a planned proposal, exactly as `change show` showed it: --plan is that planHash (a config changed since is refused as stale; show it again). --confirm names back the values `change show` listed as unconfirmed, once the person has seen them. Kept as a config version, credited to you; `change revert` undoes it. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The proposalId' },
      yes: { type: 'boolean', description: 'Make the change' },
      plan: { type: 'string', description: 'The planHash change show answered' },
      confirm: { type: 'string', description: 'The unconfirmed values after the person has seen them: comma-separated, or a JSON list when a value has a comma or space' },
    },
    required: ['id'],
  },
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const id = proposalIdOf(args.id, 'change apply')
    if (args.yes !== true) throw usageError('change apply makes the change only with --yes.', `show it first: darpan change show ${id}`)
    const plan = text(args.plan)
    if (!plan || args.plan === true) throw usageError('change apply needs --plan <planHash> from change show.', `darpan change show ${id}`)
    const params: Row = { proposalId: id, planHash: plan }
    const confirmed = confirmList(args.confirm)
    if (confirmed.length) params.confirmedIds = confirmed
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.apply#AuditChange`, params)
    if (rest.status !== 'APPLIED') throw new CliError(String(rest.statusMessage ?? `Proposal ${id} is ${String(rest.status)}; nothing changed.`), EXIT.failed, `darpan change show ${id}`)
    return { ...rest, next: 're-check so findings move: darpan findings recheck --audit <id> --period <p> --statement <s>' }
  },
}

const changeReject: Command = {
  name: 'change reject',
  summary: 'change reject <id> [--reason <text>]   decline a proposal',
  description: 'Declines an open proposal; it can no longer be applied.',
  input: { type: 'object', properties: { id: { type: 'string', description: 'The proposalId' }, reason: REASON_PROP }, required: ['id'] },
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const params: Row = { proposalId: proposalIdOf(args.id, 'change reject') }
    const reason = text(args.reason)
    if (reason && args.reason !== true) params.reason = reason
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.reject#AuditChange`, params)
    return rest
  },
}

const changeRevert: Command = {
  name: 'change revert',
  summary: 'change revert <id>                      propose putting back what an applied proposal changed',
  description: 'Makes a new planned proposal that puts back what an applied one changed. It changes nothing until you show it and `change apply` it.',
  input: PROPOSAL_ID,
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const id = proposalIdOf(args.id, 'change revert')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.revert#AuditChange`, { proposalId: id })
    return { ...rest, next: `darpan change show ${String(rest.newProposalId)}, then apply it on the person's yes` }
  },
}

const findingsLookalikes: Command = {
  name: 'findings lookalikes',
  summary: 'findings lookalikes <id> [--limit N]    the check\'s other findings, by cause, with samples',
  description: 'Counts the check\'s other findings by cause and state, and lists a few with the same cause and a few with a different one, so a cause can be checked against both before it is proposed.',
  input: { type: 'object', properties: { id: { type: 'string', description: 'Finding id' }, limit: { type: 'number', description: 'At most this many of each list, 1 to 10' } }, required: ['id'] },
  tenant: 'required',
  positional: ['id'],
  async run(ctx, args) {
    const params: Row = { findingId: findingId(args.id, 'findings lookalikes') }
    if (args.limit !== undefined) params.limit = Number(args.limit)
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>('facade.AgentReadFacadeServices.find#AuditFindingLookalikes', params)
    return rest
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-CLI-008 part 3: follow one order through every connected system.
// ---------------------------------------------------------------------------------------------------------------
const lookup: Command = {
  name: 'lookup',
  summary: 'lookup <id> | lookup --status          find an id in what Darpan already holds (ID index + findings)',
  description:
    'Finds an id as the person gave it (a Shopify order id or name, a refund or return id, a HotWax order or return id, a NetSuite number, any spelling) in what Darpan already holds: the ID index, built from every run and kept-copy read, with the records it belongs to in each system and how they connect, plus the open findings on any of them. It calls no connected system. An id no Darpan run has read yet comes back notSeen; to read fresh data, re-check the finding or statement. lookup --status shows, per kept copy, whether the index is current.',
  input: {
    type: 'object',
    properties: {
      value: { type: 'string', description: 'The id as the person gave it, e.g. 19014662389929, #GOR197527791, SO7482568' },
      status: { type: 'boolean', description: 'Whether the ID index is current for each kept copy, instead of a lookup' },
    },
  },
  tenant: 'required',
  positional: ['value'],
  async run(ctx, args) {
    if (args.status === true) {
      const got = await ctx.session.call<Row>('facade.IdIndexFacadeServices.get#IdIndexStatus', {})
      const connections = (got.connections ?? []) as Row[]
      for (const c of connections.filter((c) => c.stale)) {
        ctx.log?.(`${c.systemEnumId} ${c.connectionId}: the ID index is behind this kept copy (${c.lastStatus ?? 'not indexed'}${c.lastError ? `: ${c.lastError}` : ''}).`)
      }
      return { connections, rowCount: got.rowCount }
    }
    const value = text(args.value)
    if (!value || args.value === true) throw usageError('lookup needs the id to look up.', 'example: darpan lookup 19014662389929')
    const got = await ctx.session.call<Row>('facade.LookupFacadeServices.lookup#Order', { value })
    const found = (got.lookup ?? {}) as Row
    if (found.notSeen) ctx.log?.('No Darpan run has read this id yet.')
    return found
  },
}

// ---------------------------------------------------------------------------------------------------------------
// DAR-BE-510: the words darpan-loops calls with a LOOP-scope key to triage a run's Unexplained rows. Each is a thin call;
// the server enforces every guard. Writes send only with --yes and otherwise preview.
// ---------------------------------------------------------------------------------------------------------------
const AGENT_READ = 'facade.AgentReadFacadeServices'

const listArg = (value: unknown, flag: string, command: string, example: string, objects = false): unknown[] => {
  if (!Array.isArray(value)) throw usageError(`${command} needs --${flag} as a JSON list.`, example)
  if (objects && value.some((v) => typeof v !== 'object' || v === null || Array.isArray(v))) throw usageError(`Every item of --${flag} must be a JSON object.`, example)
  return value
}

const triageFacts: Command = {
  name: 'triage facts',
  summary: 'triage facts <runResultId> [--max N] [--peek [--keys <json>]]   the facts a run\'s triage reads; claims the rows it answers',
  description:
    'The facts a run\'s Unexplained-row triage reads: the rows not yet triaged (at most --max), the run\'s tree with every node\'s outcome and fix, the tenant\'s causes, look-alikes and knowledge. With --peek nothing is claimed and nothing is written (a dry look); --keys (a JSON list of record keys, only with --peek) answers just those rows and skips reading who last changed each node. Without it, every call claims the rows it returns for 30 minutes (it is sent without --yes on purpose: a loop needs a plain call), so a second call for the same run answers none until the claim expires; `facts.claimed` names them for `triage sort --claimed`. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      runResultId: { type: 'string', description: 'The run result to triage' },
      max: { type: 'integer', description: 'Most rows to claim (default: the tenant\'s setting)' },
      peek: { type: 'boolean', description: 'Look only: claim nothing and write nothing (bare, or =true / =false)' },
      keys: { type: 'array', description: 'With --peek only: just these record keys, e.g. ["K1","K2"]' },
    },
    required: ['runResultId'],
  },
  tenant: 'required',
  positional: ['runResultId'],
  async run(ctx, args) {
    const runResultId = required(args, 'runResultId', 'triage facts', 'example: darpan triage facts RR_100')
    const params: Row = { runResultId }
    if (args.max !== undefined) params.maxRows = positiveInt(args, 'max')
    if (args.peek === true) params.peek = true
    if (args.keys !== undefined) {
      if (args.peek !== true) throw usageError('--keys is only for a peek.', 'example: darpan triage facts RR_100 --peek --keys \'["K1"]\'')
      params.recordKeys = listArg(args.keys, 'keys', 'triage facts', 'example: --keys \'["K1","K2"]\'')
    }
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${AGENT_READ}.get#RunTriageFacts`, params)
    return rest
  },
}

// DAR-BE-533: what the in-run triage made of a result's Unexplained rows, read back. Only an EXISTING_CAUSE sort with conditions
// becomes a proposal, so this is where every other conclusion (a new cause, an unknown) is read. Reads only.
const TRIAGE_SORTS = ['EXISTING_CAUSE', 'NEW_CAUSE', 'NEEDS_CODE', 'UNKNOWN', 'NOT_SORTED']

const triageSorts: Command = {
  name: 'triage sorts',
  summary: 'triage sorts <runResultId> [--sort S] [--max N]   what the run triage made of each Unexplained row, and why',
  description:
    'What the run triage made of a run result\'s Unexplained rows: each row\'s sort (EXISTING_CAUSE, NEW_CAUSE, NEEDS_CODE, UNKNOWN, or none yet), the cause code, the reason, how many conditions it gave, the proposal it left, which triage sorted it and when, with counts by sort over the whole result. Only an EXISTING_CAUSE sort with conditions becomes a proposal, so a run with no proposals is read here. --sort keeps one sort (NOT_SORTED: rows no triage has sorted yet); --max caps the rows (default 200, at most 1000; counts are never cut). Reads only. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      runResultId: { type: 'string', description: 'The run result whose sorts to read' },
      sort: { type: 'string', description: 'Only this sort: EXISTING_CAUSE, NEW_CAUSE, NEEDS_CODE, UNKNOWN or NOT_SORTED' },
      max: { type: 'integer', description: 'Most rows answered (default 200, at most 1000)' },
    },
    required: ['runResultId'],
  },
  tenant: 'required',
  positional: ['runResultId'],
  async run(ctx, args) {
    const runResultId = required(args, 'runResultId', 'triage sorts', 'example: darpan triage sorts RR_100 --sort NEW_CAUSE')
    const params: Row = { runResultId }
    if (args.sort !== undefined) {
      const sort = String(args.sort).trim().toUpperCase()
      if (!TRIAGE_SORTS.includes(sort)) throw usageError(`--sort must be one of ${TRIAGE_SORTS.join(', ')}.`, 'example: darpan triage sorts RR_100 --sort UNKNOWN')
      params.sort = sort
    }
    if (args.max !== undefined) params.maxRows = positiveInt(args, 'max')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${AGENT_READ}.get#RunTriageSorts`, params)
    return rest
  },
}

const triageSort: Command = {
  name: 'triage sort',
  summary: 'triage sort <runResultId> --sorts <json> --claimed <json> [--yes]   record a triage\'s sorts',
  description:
    'Records a triage\'s sort of the rows it claimed (`triage facts`): --sorts is a list of {recordKey, sort, code, proposalId, reason, row} (sort is EXISTING_CAUSE, NEW_CAUSE, NEEDS_CODE or UNKNOWN); --claimed is the list of record keys `triage facts` claimed (may be empty). An EXISTING_CAUSE sort may carry row, a conclusion row of its code ({conclusionCode, outcome, carry "Y" or absent, bucket, fixActionTemplate, parentConclusionCode, conditions [{subject, fieldExpression, operator, checkValue}]}): only a loop\'s key (LOOP scope) may send one; the server makes one run-triage proposal per identical row, at most 3 a call (or links the open one), and answers its ids in proposals, the refused ones in refused. A claimed row left out of --sorts is released for the next run. Sent with source LOOPS. Without --yes it only previews. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      runResultId: { type: 'string', description: 'The run result triaged' },
      sorts: { type: 'array', description: 'The sorts: [{"recordKey":"K1","sort":"EXISTING_CAUSE","code":"CONC_1","reason":"...","row":{"conclusionCode":"CONC_1","conditions":[{"subject":"FILE_1","fieldExpression":"status","operator":"IN","checkValue":"A,B"}]}}]' },
      claimed: { type: 'array', description: 'The record keys `triage facts` claimed; [] when none' },
      yes: { type: 'boolean', description: 'Record them; without this only a preview is answered' },
    },
    required: ['runResultId', 'sorts', 'claimed'],
  },
  tenant: 'required',
  positional: ['runResultId'],
  async run(ctx, args) {
    const runResultId = required(args, 'runResultId', 'triage sort', 'example: darpan triage sort RR_100 --sorts \'[]\' --claimed \'[]\' --yes')
    const sorts = listArg(args.sorts, 'sorts', 'triage sort', 'example: --sorts \'[{"recordKey":"K1","sort":"UNKNOWN"}]\'', true)
    const claimed = listArg(args.claimed, 'claimed', 'triage sort', 'example: --claimed \'["K1"]\' (use [] when none)')
    const params = { runResultId, sorts, source: 'LOOPS', claimed }
    if (args.yes !== true) return { runResultId, sorts: sorts.length, claimed: claimed.length, recorded: false, preview: true, next: 'run it again with --yes to record' }
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.record#RunTriageSort`, params)
    return rest
  },
}

const changePropose: Command = {
  name: 'change propose',
  summary: 'change propose --run <savedRunId> --rows <json> --reason <text> [--yes]   propose conclusion rows on a run',
  description:
    'Proposes conclusion rows on a run (CONCLUSION_ROWS): --rows is the list of rows, each with conclusionCode, outcome (EXPECTED, HIDE or FIX; required on a new node), carry ("Y" or left out; "Y" only with EXPECTED), why and conditions (each with subject FILE_1 or FILE_2, fieldExpression, operator and checkValue). --reason is your reason in a sentence; it is kept as the words that asked for it. The server plans and backtests it; nothing changes until `change apply`. Without --yes it only previews. Needs editor or admin.',
  input: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'The savedRunId the rows belong to' },
      rows: { type: 'array', description: 'Conclusion rows: [{"conclusionCode":"CONC_1","outcome":"EXPECTED","carry":"Y","why":"...","conditions":[{"subject":"FILE_1","fieldExpression":"status","operator":"IN","checkValue":"A,B"}]}]' },
      reason: { type: 'string', description: 'Why, in a sentence' },
      yes: { type: 'boolean', description: 'Propose it; without this only a preview is answered' },
    },
    required: ['run', 'rows', 'reason'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const run = required(args, 'run', 'change propose', 'example: --run RS_100515')
    const rows = listArg(args.rows, 'rows', 'change propose', 'example: --rows \'[{"conclusionCode":"CONC_1","outcome":"HIDE"}]\'', true)
    if (rows.length === 0) throw usageError('--rows is empty.', 'give at least one row')
    const reason = required(args, 'reason', 'change propose', 'example: --reason "Same cause as the other runs"')
    if (args.yes !== true) return { savedRunId: run, rows: rows.length, proposed: false, preview: true, next: 'run it again with --yes to propose' }
    const params = { kind: 'CONCLUSION_ROWS', target: { savedRunId: run }, after: { rows }, personWords: reason, reasonText: reason }
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.propose#AuditChange`, params)
    return rest
  },
}

const kbSearch: Command = {
  name: 'kb search',
  summary: 'kb search <words> [--kind K] [--limit N]   knowledge entries that match, best first',
  description: 'The knowledge entries for the active tenant (its own and the product\'s, the ones meant for agents) that match the words, best first: key, tier, title, text. --kind keeps one kind (e.g. join-key); --limit is at most 20. Read only.',
  input: {
    type: 'object',
    properties: {
      words: { type: 'string', description: 'What to look for' },
      kind: { type: 'string', description: 'Only entries of this kind, e.g. join-key' },
      limit: { type: 'integer', description: 'Most entries (at most 20)' },
    },
    required: ['words'],
  },
  tenant: 'required',
  positional: ['words'],
  async run(ctx, args) {
    const words = required(args, 'words', 'kb search', 'example: darpan kb search "gift card refund"')
    const params: Row = { words }
    const kind = text(args.kind)
    if (kind && args.kind !== true) params.kind = kind
    if (args.limit !== undefined) params.limit = positiveInt(args, 'limit')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${AGENT_READ}.search#TenantAgentKnowledge`, params)
    return rest
  },
}

const kbShow: Command = {
  name: 'kb show',
  summary: 'kb show <key>                     one knowledge entry, whole',
  description: 'One knowledge entry whole (the active tenant\'s or the product\'s, meant for agents): key, tier, title, text, systems, kind, tags. A key that is unknown or not yours reads as not found. Read only.',
  input: { type: 'object', properties: { key: { type: 'string', description: 'The entry\'s key, from `kb search`' } }, required: ['key'] },
  tenant: 'required',
  positional: ['key'],
  async run(ctx, args) {
    const key = required(args, 'key', 'kb show', 'run `darpan kb search "<words>"` for a key')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${AGENT_READ}.get#TenantAgentKnowledgeEntry`, { key })
    return rest
  },
}

const conclusionsHistory: Command = {
  name: 'conclusions history',
  summary: 'conclusions history <savedRunId> [--limit N]   the config versions that changed a run\'s conclusion nodes',
  description: 'The tenant\'s config versions that changed this run\'s conclusion nodes, newest first: who, the note, the agent proposal behind it, and which nodes were added, removed or changed. --limit is at most 20. Read only.',
  input: {
    type: 'object',
    properties: {
      savedRunId: { type: 'string', description: 'The run, e.g. RS_100515' },
      limit: { type: 'integer', description: 'Most versions (at most 20)' },
    },
    required: ['savedRunId'],
  },
  tenant: 'required',
  positional: ['savedRunId'],
  async run(ctx, args) {
    const params: Row = { savedRunId: savedRunIdOf(args.savedRunId, 'conclusions history') }
    if (args.limit !== undefined) params.limit = positiveInt(args, 'limit')
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CONCLUSIONS}.get#RunConclusionHistory`, params)
    return rest
  },
}

const usageRecord: Command = {
  name: 'usage record',
  summary: 'usage record --params <json> [--yes]   report a loop\'s run-triage model spend',
  description:
    'Reports a loop\'s run-triage model spend to the tenant\'s agent ledger: --params is {role: RUN_TRIAGE, source: LOOPS, model, inputTokens, outputTokens, costMicroUsd, runResultId}; once per run result. Only a loop key may call it; the server refuses a person. Without --yes it only previews.',
  input: {
    type: 'object',
    properties: {
      params: { type: 'object', description: '{"role":"RUN_TRIAGE","source":"LOOPS","model":"...","inputTokens":0,"outputTokens":0,"costMicroUsd":0,"runResultId":"RR_1"}' },
      yes: { type: 'boolean', description: 'Report it; without this only a preview is answered' },
    },
    required: ['params'],
  },
  tenant: 'required',
  async run(ctx, args) {
    const params = args.params
    if (typeof params !== 'object' || params === null || Array.isArray(params)) throw usageError('usage record needs --params as a JSON object.', 'example: --params \'{"role":"RUN_TRIAGE","source":"LOOPS","model":"m","inputTokens":1,"outputTokens":1,"costMicroUsd":1,"runResultId":"RR_1"}\'')
    if (args.yes !== true) return { params, recorded: false, preview: true, next: 'run it again with --yes to record' }
    const { ok: _ok, messages: _messages, errors: _errors, ...rest } = await ctx.session.call<Row>(`${CHANGE}.record#AgentUsage`, params as Row)
    return rest
  },
}

export const COMMANDS: Command[] = [
  login, logout, whoami, tenants, tenantUse, api, call,
  systems, describe, runs, runStart, runStatusCommand, runWait, result, audits, report, findingsList, findingsShow, findingsByOrder, findingsRecheck, monthExport,
  auditProgress, auditSettings, auditExtracts,
  conclusionsShow, conclusionsSave, conclusionsCode, automationSync, configRestore,
  lookup, causeAdd, causeExpect, causePropose, changeList, changeShow, changePlan, changeApply, changeReject, changeRevert, findingsLookalikes,
  queryRun, data, dataQuery,
  triageFacts, triageSorts, triageSort, changePropose, kbSearch, kbShow, conclusionsHistory, usageRecord,
]

/** Longest command name that prefixes the positional words; the rest are its positionals. */
export function matchCommand(positionals: string[]): { command: Command; rest: string[] } | null {
  const sorted = [...COMMANDS].sort((a, b) => b.name.split(' ').length - a.name.split(' ').length)
  for (const command of sorted) {
    const words = command.name.split(' ')
    if (words.every((word, i) => positionals[i] === word)) return { command, rest: positionals.slice(words.length) }
  }
  return null
}

export { createSession }
