/**
 * Host half of the sidebar Git badge.
 *
 * The badge is about ONE requirement, not the whole project: every requirement
 * lives in its own directory (`reqs/<云效编号>/` in the my-project repository), and a
 * conversation is about one of them. So the tag answers
 *
 *   "Inside the requirement directory this conversation belongs to, is there
 *    anything to commit, push, or pull?"
 *
 * The route is asked once per visible Conversation:
 *
 *   GET /api/git-badge/status?path=<workspace>&session=<id>[&path=…&session=…]
 *
 * - The Client sends its rows' Session ids together with their Workspace
 *   directories, so a row whose Session is cold still gets an answer.
 * - The Host resolves each Session's requirement id from that Session's own
 *   log (`filterEvents` over the semantic text of its messages and tool calls,
 *   which carry the `reqs/<id>/…` paths it touched). The id is cached: this is
 *   the only log read the plugin performs.
 * - Requirement ids are then read out of ordinary `git` output for each
 *   Workspace at most once per poll: one `git status` lists every changed
 *   path, and one `git log` lists the files of unpushed (or incoming) commits.
 *   A whole sidebar of conversations therefore costs a handful of processes,
 *   not one per row.
 *
 * States, per requirement directory:
 *
 * - `dirty`  — that directory has uncommitted changes
 * - `ahead`  — clean, but local commits touch files in it and are not pushed
 * - `behind` — clean, but incoming commits touch files in it
 * - `clean`  — nothing to commit, push, or pull inside that directory
 * - `none`   — no requirement id could be resolved, the directory does not
 *              exist, or it is not badged (no tag is drawn)
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, resolve, sep } from 'node:path'

/** Cordis plugin name. */
export const name = 'git-badge'

/** The route carrier, the Workspace owner, the log query, and the child-process seam. */
export const inject = ['connection', 'workspaceRegistry', 'sessionQuery', 'subprocess']

/** Exact authenticated route the Client reads. */
export const STATUS_PATH = '/api/git-badge/status'

/** Exact authenticated route behind the requirement panel. */
export const WORK_ITEM_PATH = '/api/git-badge/workitem'

/** Hard ceiling on rows one request may ask about. */
const MAX_TARGETS = 80

/** How many unresolved Sessions one request may read logs for; the rest stay pending. */
const MAX_RESOLVE_PER_REQUEST = 8

/** Upper bound on cached entries before a table is dropped. */
const MAX_CACHE_ENTRIES = 512

/** How long a Session's requirement id is trusted (a conversation rarely changes requirement). */
const REQUIREMENT_TTL_MS = 10 * 60_000

/** How long a failed log read is remembered before it is tried again. */
const REQUIREMENT_FAILURE_TTL_MS = 60_000

/** How long "this requirement directory exists" is trusted. */
const DIRECTORY_TTL_MS = 60_000

/** Requirement ids one conversation may list in the panel. */
const MAX_REQUIREMENTS_PER_SESSION = 3

/** How long one work item is cached before Yunxiao is asked again. */
const WORK_ITEM_TTL_MS = 60_000

/** Collected stdout ceiling for `git status`. */
const MAX_STDOUT_BYTES = 2 * 1024 * 1024

/** Collected stderr ceiling: only the fatal line is ever read. */
const MAX_STDERR_BYTES = 16 * 1024

/** Unpushed/incoming commits considered per poll; older ones cannot be per-directory any more. */
const MAX_LOG_COMMITS = 200

/** History depth consulted for "the newest commit that names a requirement". */
const HISTORY_COMMITS = 50

/** `reqs/<id>` occurrences inside a Session's semantic text. */
const REQUIREMENT_PATTERN = /reqs\/([A-Za-z][A-Za-z0-9]{0,9}-\d{1,6})(?=[/\\\s"',}\]]|$)/gu

/** Defaults applied to the Loader row's `config`. */
const DEFAULTS = {
  /** Workspace directory names or absolute paths to badge; empty means every Git repository. */
  projects: [],
  /** Directory under the Workspace that holds one subdirectory per requirement. */
  requirementsDir: 'reqs',
  /** Draw the tag when a requirement has nothing to commit, push, or pull. */
  showClean: true,
  /** Client poll interval in milliseconds. */
  refreshMs: 15_000,
  /** How long one Workspace's git facts are reused. */
  cacheMs: 3_000,
  /** Deadline for one child process. */
  gitTimeoutMs: 4_000,
  /** Yunxiao OpenAPI origin that answers work-item reads. */
  apiBase: 'https://openapi-rdc.aliyuncs.com',
  /** Yunxiao organization that owns the work items. */
  organizationId: '',
  /** Yunxiao personal access token (`pt-...`), read-only on projex. */
  token: '',
}

/**
 * Read the row's config with defaults applied and hostile values clamped.
 * @param config - raw Loader row config, possibly absent.
 * @returns the effective settings.
 */
export function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const projects = Array.isArray(source.projects)
    ? source.projects.filter(entry => typeof entry === 'string' && entry.trim() !== '')
      .map(entry => expandProject(entry.trim()))
    : []
  const requirementsDir = typeof source.requirementsDir === 'string' && source.requirementsDir.trim() !== ''
    ? source.requirementsDir.trim().replace(/^\.\//u, '').replace(/[\\/]+$/u, '')
    : DEFAULTS.requirementsDir
  const token = typeof source.token === 'string' ? source.token.trim() : ''
  return {
    projects,
    requirementsDir,
    apiBase: typeof source.apiBase === 'string' && source.apiBase.trim() !== ''
      ? source.apiBase.trim().replace(/\/+$/u, '')
      : DEFAULTS.apiBase,
    organizationId: typeof source.organizationId === 'string' ? source.organizationId.trim() : '',
    token,
    showClean: source.showClean !== false,
    refreshMs: clampNumber(source.refreshMs, DEFAULTS.refreshMs, 3_000, 300_000),
    cacheMs: clampNumber(source.cacheMs, DEFAULTS.cacheMs, 0, 60_000),
    gitTimeoutMs: clampNumber(source.gitTimeoutMs, DEFAULTS.gitTimeoutMs, 500, 30_000),
  }
}

/**
 * Expand a leading `~` so a project entry can be written the way a shell shows it.
 * @param entry - configured project name or path.
 * @returns the absolute or bare form to match against.
 */
function expandProject(entry) {
  if (entry === '~') return homedir()
  if (entry.startsWith('~/') || entry.startsWith(`~${sep}`)) return resolve(homedir(), entry.slice(2))
  return entry
}

/**
 * Clamp one numeric setting.
 * @param value - candidate value from the row config.
 * @param fallback - value used when the candidate is not a finite number.
 * @param min - smallest accepted value.
 * @param max - largest accepted value.
 * @returns the clamped number.
 */
function clampNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * Whether a directory is the configured root itself or below it.
 * @param root - absolute root directory.
 * @param target - absolute candidate directory.
 * @returns true for the root and anything under it.
 */
function inside(root, target) {
  if (target === root) return true
  return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/**
 * Whether a path satisfies the configured project filter.
 * @param projects - effective filter entries; empty accepts everything.
 * @param path - absolute directory being badged.
 * @returns true when this directory should be badged.
 */
export function matchesProject(projects, path) {
  if (projects.length === 0) return true
  const name = basename(path)
  return projects.some((entry) => {
    if (entry === path || entry === name) return true
    if (!entry.includes('/') && !entry.includes(sep)) return false
    const cleaned = entry.replace(/^\.\//u, '').replace(/[\\/]+$/u, '')
    return path === cleaned || path.endsWith(`${sep}${cleaned}`)
  })
}

/**
 * Turn one request path into the absolute directory it names.
 * @param raw - one decoded query value.
 * @returns the absolute path, or undefined when the value is not a path.
 */
export function normalizePath(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  if (raw.includes('\0')) return undefined
  return resolve(raw)
}

/**
 * Read the branch and tracking facts out of `git status --porcelain=v1 --branch`.
 * @param text - collected stdout of the status command.
 * @returns branch, tracking facts, and changed-entry count, or undefined when the
 * output carries no branch header (so the directory is not a repository).
 */
export function parseGitStatus(text) {
  const lines = String(text).split('\n')
  const header = lines[0] ?? ''
  if (!header.startsWith('## ')) return undefined
  const body = header.slice(3)
  // An unborn branch reports "No commits yet on <name>": nothing can be pushed.
  const unborn = body.startsWith('No commits yet on ')
  const head = body.split('...')[0]?.trim() ?? ''
  // A detached HEAD has no branch name to show.
  const branch = unborn
    ? head.slice('No commits yet on '.length)
    : head.startsWith('HEAD (') ? '' : head
  const bracket = /\[([^\]]*)\]/u.exec(body)
  return {
    branch,
    unborn,
    // Without "..." the branch tracks no upstream.
    tracking: body.includes('...'),
    ahead: bracket === null ? 0 : Number(/ahead (\d+)/u.exec(bracket[1])?.[1] ?? 0),
    behind: bracket === null ? 0 : Number(/behind (\d+)/u.exec(bracket[1])?.[1] ?? 0),
    changed: lines.slice(1).filter(line => line.trim() !== '').length,
    paths: statusPaths(lines.slice(1)),
  }
}

/**
 * Paths of the entries in `git status --porcelain` rows.
 *
 * A rename row carries both paths; the second one is the current name, so it is
 * the one reported. Lines are scanned rather than split on the two status
 * columns, because a quoted path may contain anything.
 * @param rows - status lines after the branch header.
 * @returns one current path per row.
 */
export function statusPaths(rows) {
  const paths = []
  for (const row of rows) {
    if (row.trim() === '') continue
    const body = row.slice(3)
    const arrow = body.lastIndexOf(' -> ')
    const path = arrow === -1 ? body : body.slice(arrow + 4)
    paths.push(unquotePath(path))
  }
  return paths
}

/**
 * Undo the C-style quoting git applies to unusual path bytes.
 * @param path - raw path text from git.
 * @returns the path without surrounding quotes or escapes.
 */
function unquotePath(path) {
  const trimmed = path.trim()
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) return trimmed
  try {
    // `core.quotePath=false` keeps ordinary text raw; this covers an explicit quote.
    return JSON.parse(trimmed.replace(/\\([0-7]{3})/gu, (_match, octal) => `\\u0${Number.parseInt(octal, 8).toString(16).padStart(3, '0')}`))
  } catch {
    return trimmed.slice(1, -1)
  }
}

/**
 * The requirement id a repository-relative path belongs to.
 * @param requirementsDir - configured container directory, such as `reqs`.
 * @param path - repository-relative or absolute path reported by git.
 * @returns the id, or undefined when the path is outside the requirement container.
 */
export function requirementOfPath(requirementsDir, path) {
  const parts = String(path).split(/[\\/]+/u).filter(part => part !== '')
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (parts[index] !== requirementsDir) continue
    const candidate = parts[index + 1]
    if (/^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,6}$/u.test(candidate)) return candidate
  }
  return undefined
}

/**
 * Commits printed by `git log --format=%H --name-only`.
 * @param text - collected stdout.
 * @returns one entry per commit, with the paths it touched.
 */
export function logCommits(text) {
  const commits = []
  let current
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    if (/^[0-9a-f]{40}$/u.test(line)) {
      current = { hash: line, paths: [] }
      commits.push(current)
      continue
    }
    if (current !== undefined) current.paths.push(line)
  }
  return commits
}


/** Repository hosts worth linking from a work-item description. */
const REPOSITORY_HOSTS = /(^|\.)(codeup\.aliyun\.com|github\.com|gitlab\.[a-z0-9.-]+|gitee\.com|code\.ii-ai\.tech)$/iu

/**
 * Repository links mentioned by a work-item description.
 * @param description - the work item's rich-text description.
 * @returns the distinct links, with the repository name as their label.
 */
export function repositoryLinks(description) {
  const text = String(description ?? '').replace(/<[^>]*>/gu, ' ')
  const links = new Map()
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>()]+/gu)) {
    const raw = match[0].replace(/[.,;:)\]}]+$/u, '')
    let url
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (!REPOSITORY_HOSTS.test(url.hostname)) continue
    const label = repositoryLabel(url)
    // One label per repository: a description often links two paths of the
    // same checkout, which would read as "my-project · my-project".
    const key = `${url.hostname}/${label}`
    if (links.has(key)) continue
    links.set(key, { url: raw, label })
  }
  return [...links.values()]
}

/**
 * A short repository name for one link.
 * @param url - parsed repository URL.
 * @returns the repository name, falling back to the host.
 */
function repositoryLabel(url) {
  const segments = url.pathname.split('/').filter(segment => segment !== '')
  const stop = segments.findIndex(segment => segment === 'tree' || segment === 'blob' || segment === '-')
  const usable = stop === -1 ? segments : segments.slice(0, stop)
  return usable.at(-1) ?? url.hostname
}

/** A requirement id as it appears in a commit subject, such as `docs(req PROJ-123): …`. */
const SUBJECT_REQUIREMENT = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9}-\d{1,6})(?![A-Za-z0-9])/u

/**
 * Requirement ids named by a `git log --format=%H%x1f%s --name-only` history,
 * newest commit first and deduplicated.
 *
 * The commit subject is the authority: the repository rule is one commit per
 * requirement, written as `docs(req PROJ-123): …`. A commit whose subject names
 * none falls back to the requirement directory of the paths it touched.
 * @param text - collected stdout of the log command.
 * @param requirementsDir - configured requirement container directory.
 * @returns requirement ids in commit order, most recent first.
 */
export function commitRequirements(text, requirementsDir = 'reqs') {
  const ordered = []
  const seen = new Set()
  const push = (id) => {
    if (id === undefined || seen.has(id)) return
    seen.add(id)
    ordered.push(id)
  }
  let named = false
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const separator = line.indexOf('\u001f')
    if (separator !== -1) {
      const subject = line.slice(separator + 1)
      const match = SUBJECT_REQUIREMENT.exec(subject)
      named = match !== null
      if (match !== null) push(match[1])
      continue
    }
    if (named) continue
    push(requirementOfPath(requirementsDir, line))
  }
  return ordered
}

/**
 * Count the paths per requirement id, for `git status` output.
 * @param requirementsDir - configured container directory.
 * @param paths - repository-relative paths.
 * @param counts - map accumulated in place.
 */
function countByRequirement(requirementsDir, paths, counts) {
  for (const path of paths) {
    const id = requirementOfPath(requirementsDir, path)
    if (id === undefined) continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
}

/**
 * Count commits per requirement id: a commit counts once for each requirement
 * directory whose files it touched, however many files that is.
 * @param requirementsDir - configured container directory.
 * @param commits - commits from {@link logCommits}.
 * @param counts - map accumulated in place.
 */
function countCommitsByRequirement(requirementsDir, commits, counts) {
  for (const commit of commits) {
    const ids = new Set()
    for (const path of commit.paths) {
      const id = requirementOfPath(requirementsDir, path)
      if (id !== undefined) ids.add(id)
    }
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
}

/**
 * One JSON response that is never cached.
 * @param status - HTTP status code.
 * @param payload - JSON-serializable body.
 * @returns the Fetch response handed back through the shared API channel.
 */
function sendJson(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Mount the status route.
 * @param ctx - Host plugin context.
 * @param config - Loader row config.
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  /** workspace path -> { at, facts }; one poll of that repository's git output. */
  const facts = new Map()
  /** workspace path -> in-flight read. */
  const inflight = new Map()
  /** session id -> { at, value }; the requirement id that conversation is about. */
  const requirements = new Map()
  /** `${workspace}\0${id}` -> { at, value }; whether that requirement directory exists. */
  const directories = new Map()
  /** Resolved `git` executable; a failed resolution is retried after a pause. */
  let gitExecutable
  let gitFailedAt = 0
  let gitUnavailable = false

  /**
   * Resolve the `git` executable through the composition's PATH resolver.
   * @returns the executable path, or undefined when this Host has no usable git.
   */
  const resolveGit = async () => {
    if (gitExecutable !== undefined) return gitExecutable
    if (gitUnavailable && Date.now() - gitFailedAt < 30_000) return undefined
    try {
      gitExecutable = await ctx.subprocess.resolveExecutable('git')
      gitUnavailable = false
      return gitExecutable
    } catch {
      gitUnavailable = true
      gitFailedAt = Date.now()
      return undefined
    }
  }

  /**
   * Run one bounded `git` command in a directory.
   * @param path - absolute directory to read.
   * @param args - arguments after the global options.
   * @returns exit code with collected streams, or undefined when no process started.
   */
  const runGit = async (path, args) => {
    const git = await resolveGit()
    if (git === undefined) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, settings.gitTimeoutMs)
    try {
      let handle
      try {
        handle = ctx.subprocess.spawn({
          // QuotePath off keeps raw UTF-8 paths in the output this parses.
          argv: [git, '-C', path, '-c', 'core.quotePath=false', ...args],
          cwd: path,
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: MAX_STDOUT_BYTES },
            stderr: { maxBytes: MAX_STDERR_BYTES },
          },
          graceMs: 1_000,
          signal: controller.signal,
        })
      } catch {
        return undefined
      }
      const outcome = await handle.done.catch(() => undefined)
      if (outcome === undefined || outcome.exitCode === null) return { aborted: true }
      return {
        code: outcome.exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Read one Workspace's git facts: which requirement directories have changed
   * files, unpushed commits, or incoming commits.
   * @param path - absolute Workspace directory.
   * @returns the facts, or undefined when the directory is not a repository.
   */
  const readFacts = async (path) => {
    let info
    try {
      info = await stat(path)
    } catch {
      return undefined
    }
    if (!info.isDirectory()) return undefined
    const status = await runGit(path, ['status', '--porcelain=v1', '--branch', '--untracked-files=normal'])
    if (status === undefined || status.aborted === true) return undefined
    if (status.code !== 0) {
      if (/not a git repository/iu.test(status.stderr)) return undefined
      return { error: true }
    }
    const parsed = parseGitStatus(status.stdout)
    if (parsed === undefined) return undefined
    const changed = new Map()
    countByRequirement(settings.requirementsDir, parsed.paths, changed)
    const unpushed = new Map()
    const incoming = new Map()
    if (parsed.tracking && !parsed.unborn) {
      // Files touched by commits the upstream does not have, and by commits it
      // has but this checkout does not. One command each, shared by every row.
      const outgoing = await runGit(path, ['log', `-n${MAX_LOG_COMMITS}`, '--format=%H', '--name-only', '@{u}..HEAD'])
      if (outgoing !== undefined && outgoing.aborted !== true && outgoing.code === 0) {
        countCommitsByRequirement(settings.requirementsDir, logCommits(outgoing.stdout), unpushed)
      }
      const incomingLog = await runGit(path, ['log', `-n${MAX_LOG_COMMITS}`, '--format=%H', '--name-only', 'HEAD..@{u}'])
      if (incomingLog !== undefined && incomingLog.aborted !== true && incomingLog.code === 0) {
        countCommitsByRequirement(settings.requirementsDir, logCommits(incomingLog.stdout), incoming)
      }
    }
    // The newest commit that names a requirement decides which requirement a
    // conversation is about, ahead of how often the conversation mentions one.
    const history = await runGit(path, ['log', `-n${HISTORY_COMMITS}`, '--format=%H%x1f%s', '--name-only'])
    const requirementOrder = history !== undefined && history.aborted !== true && history.code === 0
      ? commitRequirements(history.stdout, settings.requirementsDir)
      : []
    return {
      branch: parsed.branch === '' ? undefined : parsed.branch,
      tracking: parsed.tracking,
      unborn: parsed.unborn,
      requirementOrder,
      changed,
      unpushed,
      incoming,
    }
  }

  /**
   * Read one Workspace through the cache, sharing a live read.
   * @param path - absolute Workspace directory.
   * @returns the facts, or undefined when the directory is not a repository.
   */
  const factsOf = async (path) => {
    const hit = facts.get(path)
    if (hit !== undefined && Date.now() - hit.at < settings.cacheMs) return hit.value
    const running = inflight.get(path)
    if (running !== undefined) return running
    const read = readFacts(path).then((value) => {
      if (facts.size >= MAX_CACHE_ENTRIES) facts.clear()
      facts.set(path, { at: Date.now(), value })
      return value
    }).finally(() => {
      inflight.delete(path)
    })
    inflight.set(path, read)
    return read
  }

  /**
   * The requirement ids one conversation mentions, most mentioned first, read
   * from its own log.
   * @param sessionId - Session id.
   * @returns the ranked ids plus whether the read itself failed, so a failure
   * can be retried sooner than a settled answer.
   */
  const readRequirement = async (sessionId) => {
    /** @type {Record<string, number>} */
    const counts = {}
    try {
      // The semantic text of a message or tool call carries the paths it used.
      const documents = await ctx.sessionQuery.filterEvents(sessionId, [{ kind: 'text', text: `${settings.requirementsDir}/` }])
      for (const document of documents) {
        const text = typeof document.text === 'string' ? document.text : ''
        for (const match of text.matchAll(REQUIREMENT_PATTERN)) {
          counts[match[1]] = (counts[match[1]] ?? 0) + 1
        }
      }
    } catch {
      // A log that cannot be read yields no requirement for now, but it is not
      // remembered as a settled answer: the next poll tries again.
      return { value: [], failed: true }
    }
    // Ranked with counts: the dominant mention decides, and equal counts fall
    // to the newest naming commit.
    const ranked = Object.entries(counts)
      .sort((left, right) => right[1] - left[1])
      .slice(0, MAX_REQUIREMENTS_PER_SESSION)
      .map(([id, count]) => ({ id, count }))
    return { value: ranked, failed: false }
  }

  /**
   * The requirement id for one Session, cached for minutes.
   * @param sessionId - Session id.
   * @returns `{ value }` when known, or undefined when this request must leave it pending.
   */
  const requirementOf = (sessionId) => {
    const hit = requirements.get(sessionId)
    if (hit === undefined) return undefined
    const ttl = hit.failed === true ? REQUIREMENT_FAILURE_TTL_MS : REQUIREMENT_TTL_MS
    return Date.now() - hit.at < ttl ? hit : undefined
  }

  /**
   * Whether a requirement directory exists inside a Workspace.
   * @param workspace - absolute Workspace directory.
   * @param id - requirement id.
   * @returns true when the directory is there.
   */
  const directoryExists = async (workspace, id) => {
    const key = `${workspace}\0${id}`
    const hit = directories.get(key)
    if (hit !== undefined && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.value
    let value = false
    try {
      value = (await stat(resolve(workspace, settings.requirementsDir, id))).isDirectory()
    } catch {
      value = false
    }
    if (directories.size >= MAX_CACHE_ENTRIES) directories.clear()
    directories.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * Build one row's answer from its Workspace facts and requirement id.
   * @param workspace - absolute Workspace directory.
   * @param sessionId - Session id.
   * @returns the wire record for that row, or undefined to leave it pending.
   */
  /**
   * The requirement one conversation is about.
   *
   * The conversation's own evidence decides: the `reqs/<id>/` directory it
   * mentions most. The repository's commit order only breaks an exact tie,
   * because a global "newest naming commit" would let an incidental mention
   * override the requirement the conversation actually wrote.
   * @param known - the conversation's ranked mentions with counts.
   * @param workspaceFacts - the Workspace's git facts, or undefined when the
   * Workspace is not a Git repository (then it has no requirement directories).
   * @returns the requirement id, or undefined when the conversation has none.
   */
  const primaryOf = (known, workspaceFacts) => {
    const mentions = known?.value ?? []
    if (mentions.length === 0) return undefined
    if (workspaceFacts === undefined) return undefined
    const [top] = mentions
    if (top === undefined) return undefined
    const ties = mentions.filter(mention => mention.count === top.count)
    if (ties.length === 1) return top.id
    const order = workspaceFacts.requirementOrder ?? []
    for (const id of order) {
      if (ties.some(mention => mention.id === id)) return id
    }
    return top.id
  }

  /**
   * Git state of one requirement directory inside one Workspace.
   * @param workspace - absolute Workspace directory.
   * @param id - requirement id.
   * @returns the record for that directory.
   */
  const dirState = async (workspace, id) => {
    if (!await directoryExists(workspace, id)) return { state: 'none', requirement: id }
    const workspaceFacts = await factsOf(workspace)
    if (workspaceFacts === undefined) return { state: 'none', requirement: id }
    if (workspaceFacts.error === true) return { state: 'error', requirement: id }
    const changed = workspaceFacts.changed.get(id) ?? 0
    const unpushed = workspaceFacts.unpushed.get(id) ?? 0
    const incoming = workspaceFacts.incoming.get(id) ?? 0
    const state = changed > 0 ? 'dirty' : unpushed > 0 ? 'ahead' : incoming > 0 ? 'behind' : 'clean'
    return {
      state,
      requirement: id,
      branch: workspaceFacts.branch,
      changed,
      ahead: unpushed,
      behind: incoming,
      at: Date.now(),
    }
  }

  /**
   * One row's answer for the sidebar tag.
   * @param workspace - absolute Workspace directory.
   * @param sessionId - Session id.
   * @returns the record, or undefined while the requirement is unresolved.
   */
  const stateOfTarget = async (workspace, sessionId) => {
    const known = requirementOf(sessionId)
    if (known === undefined) return undefined
    if ((known.value ?? []).length === 0) return { state: 'none' }
    const workspaceFacts = await factsOf(workspace)
    const id = primaryOf(known, workspaceFacts)
    if (id === undefined) return { state: 'none' }
    const record = await dirState(workspace, id)
    if (record.state === 'clean' && !settings.showClean) return { state: 'none' }
    return record
  }

  /**
   * The directories the browser may ask about: every registered Workspace and
   * the profile's default working directory.
   * @returns absolute root directories.
   */
  const allowedRoots = () => {
    const roots = []
    try {
      for (const workspace of ctx.workspaceRegistry.list()) {
        if (typeof workspace.path === 'string' && workspace.path !== '') roots.push(resolve(workspace.path))
      }
    } catch {
      // A registry that cannot be listed leaves only the default directory.
    }
    try {
      const fallback = ctx.workingDirectory?.defaultDirectory
      if (typeof fallback === 'string' && fallback !== '') roots.push(resolve(fallback))
    } catch {
      // No default directory is simply one fewer root.
    }
    return roots
  }

  /**
   * Answer one status request.
   * @param request - the authenticated Fetch request.
   * @returns the JSON response.
   */
  const serve = async (request) => {
    let url
    try {
      url = new URL(request.url, 'http://localhost')
    } catch {
      return sendJson(400, { ok: false, reason: 'bad-url' })
    }
    const paths = url.searchParams.getAll('path')
    const sessions = url.searchParams.getAll('session')
    if (paths.length !== sessions.length) return sendJson(400, { ok: false, reason: 'unpaired' })
    const roots = allowedRoots()
    /** Distinct (workspace, session) rows, in request order. */
    const targets = []
    const seen = new Set()
    for (let index = 0; index < sessions.length && targets.length < MAX_TARGETS; index += 1) {
      const sessionId = sessions[index]
      const workspace = normalizePath(paths[index])
      if (typeof sessionId !== 'string' || sessionId === '' || workspace === undefined) continue
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      // A directory outside every Workspace is never read.
      if (!roots.some(root => inside(root, workspace))) continue
      if (!matchesProject(settings.projects, workspace)) continue
      targets.push({ sessionId, workspace })
    }
    const unresolved = targets.filter(target => requirementOf(target.sessionId) === undefined)
    // Reading a log is the expensive part, so only a few rows are resolved per
    // request; the Client asks again shortly while anything is pending.
    const batch = unresolved.slice(0, MAX_RESOLVE_PER_REQUEST)
    await Promise.all(batch.map(async (target) => {
      const result = await readRequirement(target.sessionId)
      if (requirements.size >= MAX_CACHE_ENTRIES) requirements.clear()
      requirements.set(target.sessionId, { at: Date.now(), value: result.value, failed: result.failed })
    }))
    const rows = {}
    const pending = []
    await Promise.all(targets.map(async (target) => {
      const record = await stateOfTarget(target.workspace, target.sessionId)
      if (record === undefined) pending.push(target.sessionId)
      else rows[target.sessionId] = record
    }))
    return sendJson(200, {
      ok: true,
      gitAvailable: !gitUnavailable,
      refreshMs: settings.refreshMs,
      sessions: rows,
      pending,
    })
  }

  /** serial -> { at, value }; one Yunxiao work-item read, and how it went. */
  const workItems = new Map()
  /** Cached access facts: the PAT and the organization it belongs to. */
  let accessCache

  /**
   * Read the Yunxiao PAT the profile's MCP row already uses, so the panel needs
   * no second copy of the credential and token rotation stays in one place.
   * @returns the bearer token, or an empty string when no MCP row provides one.
   */
  const discoverToken = () => {
    try {
      const editor = ctx.get?.('configEditor')
      for (const entry of editor?.entries?.() ?? []) {
        const config = entry?.options?.config
        if (config === null || typeof config !== 'object') continue
        if (config.serverName !== 'yunxiao') continue
        const authorization = config.headers?.Authorization ?? config.headers?.authorization
        if (typeof authorization !== 'string') continue
        const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim())
        if (match !== null) return match[1].trim()
      }
    } catch {
      // A missing or unreadable editor simply means no discovered credential.
    }
    return ''
  }

  /**
   * The PAT and organization the panel may read with: configured values first,
   * then the MCP row's token and the organization that token belongs to.
   * @returns `{ token, organizationId }`, empty parts when unavailable.
   */
  const credentials = async () => {
    const token = settings.token !== '' ? settings.token : discoverToken()
    if (token === '') return { token: '', organizationId: '' }
    if (settings.organizationId !== '') return { token, organizationId: settings.organizationId }
    if (accessCache !== undefined && Date.now() - accessCache.at < 10 * 60_000) {
      return { token, organizationId: accessCache.organizationId }
    }
    try {
      const response = await fetch(`${settings.apiBase}/oapi/v1/platform/user`, {
        headers: { 'x-yunxiao-token': token, accept: 'application/json' },
      })
      if (response.ok) {
        const profile = await response.json()
        const organizationId = typeof profile?.lastOrganization === 'string' ? profile.lastOrganization : ''
        accessCache = { at: Date.now(), organizationId }
        return { token, organizationId }
      }
    } catch {
      // An unreachable platform endpoint leaves the organization unknown.
    }
    return { token, organizationId: '' }
  }

  /**
   * Read one Yunxiao work item through the OpenAPI the MCP server also uses.
   * @param serial - work-item serial number, such as `PROJ-123`.
   * @param refresh - bypass the cached answer.
   * @returns the projected work item, or a named failure state.
   */
  const readWorkItem = async (serial, refresh) => {
    const hit = workItems.get(serial)
    if (!refresh && hit !== undefined && Date.now() - hit.at < (hit.failure === true ? 10_000 : WORK_ITEM_TTL_MS)) {
      return hit.value
    }
    const { token, organizationId } = await credentials()
    if (token === '' || organizationId === '') return { state: 'unconfigured' }
    const endpoint = `${settings.apiBase}/oapi/v1/projex/organizations/${encodeURIComponent(organizationId)}`
      + `/workitems/${encodeURIComponent(serial)}`
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, 8_000)
    try {
      const response = await fetch(endpoint, {
        headers: { 'x-yunxiao-token': token, accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        const failure = response.status === 401 || response.status === 403 ? 'unauthorized' : 'failed'
        const value = { state: failure, code: response.status }
        if (workItems.size >= MAX_CACHE_ENTRIES) workItems.clear()
        workItems.set(serial, { at: Date.now(), value, failure: true })
        return value
      }
      const payload = await response.json()
      const value = {
        state: 'ok',
        id: typeof payload?.serialNumber === 'string' ? payload.serialNumber : serial,
        title: typeof payload?.subject === 'string' ? payload.subject : '',
        status: typeof payload?.status?.displayName === 'string'
          ? payload.status.displayName
          : typeof payload?.status?.name === 'string' ? payload.status.name : '',
        assignee: typeof payload?.assignedTo?.name === 'string' ? payload.assignedTo.name : '',
        type: typeof payload?.workitemType?.name === 'string' ? payload.workitemType.name : '',
        space: typeof payload?.space?.name === 'string' ? payload.space.name : '',
        url: `https://devops.aliyun.com/projex/req/${encodeURIComponent(serial)}`,
        repos: repositoryLinks(payload?.description),
        updatedAt: Number.isFinite(payload?.gmtModified) ? payload.gmtModified : undefined,
      }
      if (workItems.size >= MAX_CACHE_ENTRIES) workItems.clear()
      workItems.set(serial, { at: Date.now(), value })
      return value
    } catch {
      // A timeout or transport failure keeps the panel usable with what it has.
      return { state: 'failed' }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Answer one requirement-panel request: the work items this conversation is
   * about, each with its state and its requirement directory's git state.
   * @param request - the authenticated Fetch request.
   * @returns the JSON response.
   */
  const serveWorkItem = async (request) => {
    let url
    try {
      url = new URL(request.url, 'http://localhost')
    } catch {
      return sendJson(400, { ok: false, reason: 'bad-url' })
    }
    const sessionId = (url.searchParams.get('session') ?? '').trim()
    const workspace = normalizePath(url.searchParams.get('path') ?? undefined)
    const refresh = url.searchParams.get('refresh') === '1'
    if (sessionId === '' || workspace === undefined) return sendJson(400, { ok: false, reason: 'bad-request' })
    if (!allowedRoots().some(root => inside(root, workspace))) return sendJson(403, { ok: false, reason: 'outside-workspace' })
    let known = requirementOf(sessionId)
    if (known === undefined) {
      const result = await readRequirement(sessionId)
      if (requirements.size >= MAX_CACHE_ENTRIES) requirements.clear()
      requirements.set(sessionId, { at: Date.now(), value: result.value, failed: result.failed })
      known = requirementOf(sessionId)
    }
    if (known === undefined) return sendJson(200, { ok: true, pending: true, items: [], others: [] })
    const ids = (known.value ?? []).map(mention => mention.id)
    if (ids.length === 0) return sendJson(200, { ok: true, pending: false, items: [], others: [] })
    // One conversation writes one requirement; the newest commit that names a
    // requirement it mentioned decides which. The rest are only mentions.
    if (refresh) facts.delete(workspace)
    const workspaceFacts = await factsOf(workspace)
    const primary = primaryOf(known, workspaceFacts)
    if (primary === undefined) return sendJson(200, { ok: true, pending: false, items: [], others: [], refreshMs: settings.refreshMs })
    // A manual refresh re-reads the working trees too, not only Yunxiao.
    const item = {
      requirement: primary,
      workItem: await readWorkItem(primary, refresh),
      git: await dirState(workspace, primary),
    }
    return sendJson(200, {
      ok: true,
      pending: false,
      items: [item],
      others: ids.filter(id => id !== primary),
      refreshMs: settings.refreshMs,
    })
  }

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: WORK_ITEM_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: serveWorkItem,
    })
    let released = false
    return () => {
      if (released) return
      released = true
      void dispose()
    }
  }, `git-badge: GET ${WORK_ITEM_PATH}`)

  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: serve,
    })
    let released = false
    return () => {
      if (released) return
      released = true
      void dispose()
    }
  }, `git-badge: GET ${STATUS_PATH}`)
}
