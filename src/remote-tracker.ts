// Tracks paired Remote Orca Servers through the read-only local `orca` CLI.
//
// Discovery:
//   * `orca environment list --json` -> paired servers (`{ environments: [...] }`);
//   * merged (deduplicated by selector) with `server: { name, on }` entries from
//     `orca bot list --json` (shared from BotTracker when available).
//
// Polling:
//   * `orca worktree ps --environment <selector> --json` -> remote worktrees and
//     their agents. Runs on an adaptive interval (15 s normal, 60 s while the
//     island is hidden and Orca is in the foreground) with bounded concurrency.
//   * Each server has independent offline/timeout backoff (30 s -> 60 s ->
//     120 s cap) so an unreachable server never stalls other servers or local
//     monitoring and never floods the log.
//
// Projection:
//   * Active / permission (`blocked`) / waiting / unread-done / recently active
//     remote workspaces and agents become `IslandItemView` rows labelled with
//     their server name. Inactive worktrees with no agents (historical zombies)
//     are filtered out.
//   * Completion transitions set an unread flag; `onUnreadDone` fires once for
//     newly completed/failed unread rows after the first poll.

import {
  OrcaCliError,
  isValidEnvironmentSelector,
  type BotInfo,
  type OrcaEnvironment,
  type OrcaRemoteAgent,
  type OrcaRemoteWorktree
} from './cli'
import { clipText } from './protocol'
import { countItems, isTerminalState, itemSortRank } from './agent-tracker'
import type {
  AgentState,
  IslandCounts,
  IslandItemView,
  JumpTarget,
  RemoteMonitorView,
  RemoteServerState,
  RemoteServerStatusView
} from './types'

export const DEFAULT_REMOTE_POLL_INTERVAL_MS = 15_000
export const DEFAULT_REMOTE_THROTTLED_INTERVAL_MS = 60_000
export const DEFAULT_REMOTE_RECENT_WINDOW_MS = 5 * 60_000
export const DEFAULT_REMOTE_BACKOFF_BASE_MS = 30_000
export const DEFAULT_REMOTE_BACKOFF_MAX_MS = 120_000
export const DEFAULT_REMOTE_MAX_SERVERS = 8
export const DEFAULT_REMOTE_CONCURRENCY = 3

const FUTURE_ACTIVITY_SKEW_MS = 60_000

/** The subset of the CLI wrapper the remote tracker needs. */
export interface RemoteCli {
  listEnvironments(): Promise<OrcaEnvironment[]>
  listWorktreePs(environment: string): Promise<OrcaRemoteWorktree[]>
  /** Optional fallback discovery from `bot list` server entries. */
  listBots?(): Promise<BotInfo[]>
}

export interface RemoteAdaptivePollState {
  islandVisible: boolean
  orcaVisible: boolean
  orcaFocused: boolean
}

export interface RemotePollDelay {
  delayMs: number
  throttled: boolean
  reason: 'normal' | 'island-hidden-orca-foreground'
}

export function computeRemotePollDelay(
  state: RemoteAdaptivePollState,
  baseIntervalMs: number = DEFAULT_REMOTE_POLL_INTERVAL_MS,
  throttledIntervalMs: number = DEFAULT_REMOTE_THROTTLED_INTERVAL_MS
): RemotePollDelay {
  const base = Math.max(1000, Math.trunc(baseIntervalMs))
  const slow = Math.max(base, Math.trunc(throttledIntervalMs))
  if (!state.islandVisible && state.orcaVisible && state.orcaFocused) {
    return { delayMs: slow, throttled: true, reason: 'island-hidden-orca-foreground' }
  }
  return { delayMs: base, throttled: false, reason: 'normal' }
}

/** 30 s -> 60 s -> 120 s cap (exponential, clamped). */
export function computeRemoteBackoffDelay(
  consecutiveFailures: number,
  baseMs: number = DEFAULT_REMOTE_BACKOFF_BASE_MS,
  maxMs: number = DEFAULT_REMOTE_BACKOFF_MAX_MS
): number {
  const failures = Math.max(1, Math.trunc(consecutiveFailures))
  const base = Math.max(1000, Math.trunc(baseMs))
  const cap = Math.max(base, Math.trunc(maxMs))
  return Math.min(cap, base * 2 ** Math.min(failures - 1, 8))
}

export interface RemoteBackoffRecord {
  consecutiveFailures: number
  nextRetryAt: number | null
  lastOkAt: number | null
  lastError: string | null
  lastLoggedFailures: number
}

/** Per-server offline backoff shared by RemoteTracker and BotTracker. */
export class RemoteBackoffTracker {
  private readonly records = new Map<string, RemoteBackoffRecord>()

  constructor(
    private readonly baseMs: number = DEFAULT_REMOTE_BACKOFF_BASE_MS,
    private readonly maxMs: number = DEFAULT_REMOTE_BACKOFF_MAX_MS
  ) {}

  get(selector: string): RemoteBackoffRecord | undefined {
    return this.records.get(selector)
  }

  /** True while the server is in backoff and its next retry is in the future. */
  shouldSkip(selector: string, now: number): boolean {
    const record = this.records.get(selector)
    if (!record || record.nextRetryAt === null || record.consecutiveFailures === 0) return false
    return now < record.nextRetryAt
  }

  recordSuccess(selector: string, now: number): void {
    const existing = this.records.get(selector)
    this.records.set(selector, {
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastOkAt: now,
      lastError: null,
      lastLoggedFailures: 0
    })
  }

  recordFailure(
    selector: string,
    now: number,
    error: string
  ): { delayMs: number; failures: number; shouldLog: boolean } {
    const previous = this.records.get(selector)
    const failures = (previous?.consecutiveFailures ?? 0) + 1
    const delayMs = computeRemoteBackoffDelay(failures, this.baseMs, this.maxMs)
    // Log only the first three escalating failures (30 s, 60 s, 120 s); the
    // 120 s cap repeats silently so an offline server never floods the log.
    const shouldLog = failures <= 3 && failures !== (previous?.lastLoggedFailures ?? 0)
    this.records.set(selector, {
      consecutiveFailures: failures,
      nextRetryAt: now + delayMs,
      lastOkAt: previous?.lastOkAt ?? null,
      lastError: clipText(error, 300),
      lastLoggedFailures: shouldLog ? failures : (previous?.lastLoggedFailures ?? 0)
    })
    return { delayMs, failures, shouldLog }
  }

  prune(activeSelectors: Iterable<string>): void {
    const keep = new Set(activeSelectors)
    for (const selector of [...this.records.keys()]) {
      if (!keep.has(selector)) this.records.delete(selector)
    }
  }

  reset(): void {
    this.records.clear()
  }
}

export interface RemoteServerDescriptor {
  /** Stable selector passed to `--environment`. */
  selector: string
  /** Display name shown in the panel and row labels. */
  name: string
  id: string
}

export interface RemoteProjectedItem {
  id: string
  state: AgentState
  /** Worktree-level unread flag supplied by `worktree ps`. */
  unreadFromSource: boolean
  /** Worktree activity fell inside the recent window. */
  recent: boolean
  title: string
  subtitle: string
  agent?: string
  workspaceId?: string
  workspaceName?: string
  terminalId?: string
  sessionId?: string
  hostLabel: string
  startedAt: number
  updatedAt: number
  target: JumpTarget
}

function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function mapRemoteAgentState(raw: unknown): AgentState | null {
  const value = normalized(raw).replace(/-/g, '_')
  switch (value) {
    case 'working':
    case 'active':
    case 'running':
    case 'in_progress':
      return 'working'
    case 'blocked':
    case 'permission':
    case 'needs_you':
    case 'needsyou':
      return 'blocked'
    case 'waiting':
    case 'pending':
      return 'waiting'
    case 'done':
    case 'completed':
      return 'done'
    case 'failed':
    case 'error':
      return 'failed'
    default:
      return null
  }
}

function workspaceAlertState(worktree: OrcaRemoteWorktree): AgentState | null {
  const values = [worktree.status, worktree.sidebarStatus, worktree.workspaceStatus].map(normalized)
  if (values.some((value) => value === 'permission' || value === 'blocked')) return 'blocked'
  if (values.some((value) => value === 'waiting')) return 'waiting'
  return null
}

function isWorkspaceActive(worktree: OrcaRemoteWorktree): boolean {
  const values = [worktree.status, worktree.sidebarStatus].map(normalized)
  return values.some((value) => value === 'active' || value === 'working')
}

function worktreeLabel(worktree: OrcaRemoteWorktree): string {
  return worktree.displayName || worktree.repo || '工作区'
}

function agentTitle(agent: OrcaRemoteAgent, worktree: OrcaRemoteWorktree): string {
  const title =
    agent.taskTitle || agent.conversationName || agent.displayName || worktreeLabel(worktree)
  return clipText(title || '远程 Agent', 200)
}

/**
 * Projects one remote worktree and its agents into island rows.
 *
 * Rules:
 *   * Inactive worktrees with no agents (and no workspace alert/unread) are
 *     historical zombies and are skipped.
 *   * Working / blocked / waiting agents are always included.
 *   * Done / failed agents are included when the worktree is active, unread or
 *     recently active (so old inactive history stays out of the island).
 *   * Workspace-level permission/waiting overrides an active agent's state.
 *   * A worktree with no projected agent rows still produces a workspace row
 *     when it is blocked, waiting, unread or active with no agents.
 */
export function projectRemoteWorktree(
  worktree: OrcaRemoteWorktree,
  serverName: string,
  selector: string,
  now: number,
  recentWindowMs: number = DEFAULT_REMOTE_RECENT_WINDOW_MS
): RemoteProjectedItem[] {
  const label = serverName || selector
  const worktreeName = worktreeLabel(worktree)
  const alert = workspaceAlertState(worktree)
  const active = isWorkspaceActive(worktree)
  const unread = worktree.unread === true
  const agents = Array.isArray(worktree.agents) ? worktree.agents : []
  const lastActivityAt =
    typeof worktree.lastActivityAt === 'number' && Number.isFinite(worktree.lastActivityAt)
      ? worktree.lastActivityAt
      : null
  const recent =
    lastActivityAt !== null &&
    now - lastActivityAt >= -FUTURE_ACTIVITY_SKEW_MS &&
    now - lastActivityAt <= Math.max(0, recentWindowMs)
  const startedAt = lastActivityAt ?? now
  const updatedAt = lastActivityAt ?? now

  if (agents.length === 0 && !active && alert === null && !unread) {
    // Inactive, no agents, no alert/unread: zombie history.
    return []
  }

  const items: RemoteProjectedItem[] = []
  agents.forEach((agent, index) => {
    let state = mapRemoteAgentState(agent.state)
    if (
      alert !== null &&
      state !== 'blocked' &&
      state !== 'waiting' &&
      state !== 'failed' &&
      (state === 'working' || state === 'done' || state === null)
    ) {
      state = alert
    }
    if (!state) return
    const terminal = state === 'done' || state === 'failed'
    if (terminal && !active && !unread && !recent) return
    const terminalId = clipText(agent.address || agent.paneKey, 500)
    const workspaceId = clipText(worktree.worktreeId, 500)
    if (!terminalId || !workspaceId) return
    const key = clipText(agent.paneKey || agent.address || `${worktree.worktreeId}:${index}`, 440)
    items.push({
      id: `remote:agent:${selector}:${key}`,
      state,
      unreadFromSource: unread,
      recent,
      title: agentTitle(agent, worktree),
      subtitle: `远程 ${clipText(label, 120)} · ${clipText(worktreeName, 160)}`,
      ...(agent.agentType ? { agent: clipText(agent.agentType, 128) } : {}),
      workspaceId,
      workspaceName: clipText(worktreeName, 500),
      terminalId,
      ...(agent.orcaSessionId ? { sessionId: clipText(agent.orcaSessionId, 500) } : {}),
      hostLabel: clipText(label, 120),
      startedAt,
      updatedAt,
      target: {
        type: 'terminal',
        terminalId,
        workspaceId,
        environment: selector
      }
    })
  })

  if (items.length === 0) {
    let state: AgentState | null = alert
    if (state === null && unread) state = 'done'
    if (state === null && active && agents.length === 0) state = 'working'
    if (state === null) return []
    const workspaceId = clipText(worktree.worktreeId, 500)
    if (!workspaceId) return []
    items.push({
      id: `remote:workspace:${selector}:${workspaceId}`,
      state,
      unreadFromSource: unread,
      recent,
      title: clipText(worktreeName, 200),
      subtitle: `远程 ${clipText(label, 120)} · 工作区`,
      workspaceId,
      workspaceName: clipText(worktreeName, 500),
      hostLabel: clipText(label, 120),
      startedAt,
      updatedAt,
      target: {
        type: 'workspace',
        workspaceId,
        environment: selector
      }
    })
  }

  return items
}

async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number
): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  const limit = Math.max(1, Math.min(Math.trunc(concurrency), tasks.length || 1))
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= tasks.length) return
      results[index] = await tasks[index]()
    }
  })
  await Promise.all(workers)
  return results
}

interface ServerMeta extends RemoteServerDescriptor {
  order: number
}

interface RemoteEntryInternal {
  item: IslandItemView
  serverKey: string
  fingerprint: string
}

export interface RemoteTrackerOptions {
  cli: RemoteCli
  now?: () => number
  log?: (message: string) => void
  onChange?: (reason: string) => void
  /** Fires for each newly observed unread terminal item after the first poll. */
  onUnreadDone?: (items: IslandItemView[]) => void
  enabled?: boolean
  baseIntervalMs?: number
  throttledIntervalMs?: number
  recentWindowMs?: number
  maxServers?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  maxConcurrency?: number
  adaptive?: RemoteAdaptivePollState
  /** Extra server discovery (`bot list` server entries), merged and deduped. */
  discoverBotServers?: () => Promise<Array<{ name: string; on: string }>>
  /** Remote bot count shown in the panel status block. */
  getRemoteBotCount?: () => number
  /** Test seam for timers; defaults to global setTimeout/clearTimeout. */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export class RemoteTracker {
  private readonly cli: RemoteCli
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly onChange: ((reason: string) => void) | undefined
  private readonly onUnreadDone: ((items: IslandItemView[]) => void) | undefined
  private readonly baseIntervalMs: number
  private readonly throttledIntervalMs: number
  private readonly recentWindowMs: number
  private readonly maxServers: number
  private readonly maxConcurrency: number
  private readonly discoverBotServers: (() => Promise<Array<{ name: string; on: string }>>) | undefined
  private readonly getRemoteBotCount: (() => number) | undefined
  private readonly setTimerFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimerFn: (timer: ReturnType<typeof setTimeout>) => void
  private readonly backoff: RemoteBackoffTracker

  private enabled: boolean
  private started = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private adaptive: RemoteAdaptivePollState
  private polling = false
  private pendingPoll = false
  private inflight: Promise<void> | null = null

  private serverMeta = new Map<string, ServerMeta>()
  private entries: RemoteEntryInternal[] = []
  private previousStates = new Map<string, { state: AgentState; unread: boolean }>()
  private hasPolled = false
  private lastSignature = ''
  private lastPolledAt: number | null = null
  private lastError: string | null = null
  private currentDelay: RemotePollDelay

  constructor(options: RemoteTrackerOptions) {
    this.cli = options.cli
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => {})
    this.onChange = options.onChange
    this.onUnreadDone = options.onUnreadDone
    this.enabled = options.enabled ?? true
    this.baseIntervalMs = options.baseIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS
    this.throttledIntervalMs = options.throttledIntervalMs ?? DEFAULT_REMOTE_THROTTLED_INTERVAL_MS
    this.recentWindowMs = options.recentWindowMs ?? DEFAULT_REMOTE_RECENT_WINDOW_MS
    this.maxServers = Math.max(1, Math.trunc(options.maxServers ?? DEFAULT_REMOTE_MAX_SERVERS))
    this.maxConcurrency = Math.max(1, Math.trunc(options.maxConcurrency ?? DEFAULT_REMOTE_CONCURRENCY))
    this.discoverBotServers = options.discoverBotServers
    this.getRemoteBotCount = options.getRemoteBotCount
    this.setTimerFn = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimerFn = options.clearTimer ?? ((timer) => clearTimeout(timer))
    this.backoff = new RemoteBackoffTracker(
      options.backoffBaseMs ?? DEFAULT_REMOTE_BACKOFF_BASE_MS,
      options.backoffMaxMs ?? DEFAULT_REMOTE_BACKOFF_MAX_MS
    )
    this.adaptive = options.adaptive ?? {
      islandVisible: true,
      orcaVisible: true,
      orcaFocused: true
    }
    this.currentDelay = this.computeDelay()
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  get isStarted(): boolean {
    return this.started
  }

  get isThrottled(): boolean {
    return this.currentDelay.throttled
  }

  get pollIntervalMs(): number {
    return this.currentDelay.delayMs
  }

  start(): void {
    if (this.started) return
    this.started = true
    if (!this.enabled) return
    this.pollAndReschedule()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) {
      this.clearTimerFn(this.timer)
      this.timer = null
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      if (this.timer !== null) {
        this.clearTimerFn(this.timer)
        this.timer = null
      }
      this.entries = []
      this.previousStates.clear()
      this.serverMeta.clear()
      this.backoff.reset()
      this.hasPolled = false
      this.lastSignature = ''
      this.lastError = null
      this.lastPolledAt = null
      this.emitChange('disabled')
      return
    }
    this.emitChange('enabled')
    if (this.started && this.timer === null) this.pollAndReschedule()
  }

  setAdaptiveState(state: RemoteAdaptivePollState): void {
    const next: RemoteAdaptivePollState = {
      islandVisible: state.islandVisible,
      orcaVisible: state.orcaVisible,
      orcaFocused: state.orcaFocused
    }
    if (
      next.islandVisible === this.adaptive.islandVisible &&
      next.orcaVisible === this.adaptive.orcaVisible &&
      next.orcaFocused === this.adaptive.orcaFocused
    ) {
      return
    }
    this.adaptive = next
    const delay = this.computeDelay()
    const changed =
      delay.delayMs !== this.currentDelay.delayMs || delay.throttled !== this.currentDelay.throttled
    this.currentDelay = delay
    if (changed) {
      if (this.started && this.enabled && this.timer !== null) {
        this.clearTimerFn(this.timer)
        this.timer = null
        this.scheduleNext(delay.delayMs)
      }
      this.emitChange('adaptive')
    }
  }

  private computeDelay(): RemotePollDelay {
    return computeRemotePollDelay(this.adaptive, this.baseIntervalMs, this.throttledIntervalMs)
  }

  private scheduleNext(delayMs?: number): void {
    if (!this.started || !this.enabled || this.timer !== null) return
    const delay = delayMs ?? this.currentDelay.delayMs
    this.timer = this.setTimerFn(() => {
      this.timer = null
      this.pollAndReschedule()
    }, delay)
  }

  private pollAndReschedule(): void {
    void this.pollNow()
      .catch((error) => {
        this.log(`远程服务器轮询失败：${describeError(error)}`)
      })
      .finally(() => {
        this.scheduleNext()
      })
  }

  /** Runs one poll now. Concurrent calls coalesce into one follow-up poll. */
  pollNow(): Promise<void> {
    if (this.polling) {
      this.pendingPoll = true
      return this.inflight ?? Promise.resolve()
    }
    this.polling = true
    const run = this.doPoll().finally(() => {
      this.polling = false
      this.inflight = null
      if (this.pendingPoll) {
        this.pendingPoll = false
        if (this.enabled) {
          void this.pollNow().catch(() => {})
        }
      }
    })
    this.inflight = run
    return run
  }

  private async discoverServers(): Promise<{
    servers: RemoteServerDescriptor[]
    error: string | null
    complete: boolean
  }> {
    const found = new Map<string, RemoteServerDescriptor>()
    let error: string | null = null
    let complete = true
    const add = (descriptor: RemoteServerDescriptor): void => {
      const existing = found.get(descriptor.selector)
      if (!existing) {
        found.set(descriptor.selector, descriptor)
        return
      }
      if (!existing.name && descriptor.name) existing.name = descriptor.name
      if (!existing.id && descriptor.id) existing.id = descriptor.id
    }

    try {
      const environments = await this.cli.listEnvironments()
      for (const environment of environments) {
        const name = (environment.name || '').trim()
        const id = (environment.id || '').trim()
        const selector = isValidEnvironmentSelector(name)
          ? name
          : isValidEnvironmentSelector(id)
            ? id
            : ''
        if (!selector) continue
        add({ selector, id, name: name || id || selector })
      }
    } catch (caught) {
      error = describeError(caught)
      complete = false
    }

    try {
      const botServers = this.discoverBotServers
        ? await this.discoverBotServers()
        : this.cli.listBots
          ? (await this.cli.listBots()).flatMap((bot) =>
              bot.remote && bot.server ? [bot.server] : []
            )
          : []
      for (const server of botServers) {
        const name = (server.name || '').trim()
        const on = (server.on || '').trim()
        const selector = isValidEnvironmentSelector(on)
          ? on
          : isValidEnvironmentSelector(name)
            ? name
            : ''
        if (!selector) continue
        add({ selector, id: '', name: name || selector })
      }
    } catch (caught) {
      if (!error) {
        error = describeError(caught)
        complete = false
      }
    }

    const servers = [...found.values()]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.selector < b.selector ? -1 : 1))
      .slice(0, this.maxServers)
    return { servers, error, complete }
  }

  private async doPoll(): Promise<void> {
    const now = this.now()
    this.currentDelay = this.computeDelay()
    if (!this.enabled) return

    const discovery = await this.discoverServers()
    if (!discovery.error || discovery.servers.length > 0 || this.serverMeta.size === 0) {
      const nextMeta = new Map<string, ServerMeta>()
      discovery.servers.forEach((server, index) => {
        nextMeta.set(server.selector, { ...server, order: index })
      })
      this.serverMeta = nextMeta
    }
    if (discovery.complete) {
      this.backoff.prune(this.serverMeta.keys())
    }

    const servers = [...this.serverMeta.values()].sort((a, b) => a.order - b.order)
    const dueServers = servers.filter((server) => !this.backoff.shouldSkip(server.selector, now))

    const results = await runWithConcurrency(
      dueServers.map((server) => async () => {
        try {
          const worktrees = await this.cli.listWorktreePs(server.selector)
          this.backoff.recordSuccess(server.selector, now)
          return { server, worktrees, ok: true as const, error: null as string | null }
        } catch (caught) {
          const message = describeError(caught)
          const failure = this.backoff.recordFailure(server.selector, now, message)
          if (failure.shouldLog) {
            this.log(
              `远程服务器 ${server.name} 轮询失败（连续 ${failure.failures} 次，${Math.round(failure.delayMs / 1000)} 秒后重试）：${message}`
            )
          }
          return { server, worktrees: [] as OrcaRemoteWorktree[], ok: false as const, error: message }
        }
      }),
      this.maxConcurrency
    )

    const firstPoll = !this.hasPolled
    const next: RemoteEntryInternal[] = []
    const nextPrevious = new Map<string, { state: AgentState; unread: boolean }>()
    const fresh: IslandItemView[] = []
    const pollErrors: string[] = []

    for (const result of results) {
      if (!result.ok) {
        if (result.error) pollErrors.push(`${result.server.name}: ${result.error}`)
        continue
      }
      for (const worktree of result.worktrees) {
        const projected = projectRemoteWorktree(
          worktree,
          result.server.name,
          result.server.selector,
          now,
          this.recentWindowMs
        )
        for (const row of projected) {
          const terminal = row.state === 'done' || row.state === 'failed'
          const previous = this.previousStates.get(row.id)
          let unread = false
          if (terminal) {
            if (firstPoll) {
              unread = row.unreadFromSource
            } else if (previous) {
              if (!isTerminalState(previous.state)) unread = true
              else if (previous.state !== row.state) unread = true
              else unread = previous.unread
            } else {
              // A terminal row first observed after startup counts as unread
              // when the worktree says unread or was recently active.
              unread = row.unreadFromSource || row.recent
            }
          }
          const item: IslandItemView = {
            id: row.id,
            kind: 'agent',
            source: 'terminal',
            state: row.state,
            unread,
            title: row.title,
            subtitle: row.subtitle,
            ...(row.agent ? { agent: row.agent } : {}),
            ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
            ...(row.workspaceName ? { workspaceName: row.workspaceName } : {}),
            ...(row.terminalId ? { terminalId: row.terminalId } : {}),
            ...(row.sessionId ? { sessionId: row.sessionId } : {}),
            hostLabel: row.hostLabel,
            startedAt: row.startedAt,
            updatedAt: row.updatedAt,
            elapsedMs: 0,
            target: row.target
          }
          nextPrevious.set(item.id, { state: item.state, unread })
          next.push({
            item,
            serverKey: result.server.selector,
            fingerprint: `${item.state}|${item.updatedAt}|${item.title}`
          })
          const newlyUnread =
            !firstPoll &&
            terminal &&
            unread &&
            (!previous ||
              !previous.unread ||
              !isTerminalState(previous.state) ||
              previous.state !== item.state)
          if (newlyUnread) fresh.push(item)
        }
      }
    }

    next.sort((a, b) => {
      const rank = itemSortRank(a.item) - itemSortRank(b.item)
      if (rank !== 0) return rank
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0
    })

    // Surface offline servers (including backoff state) in the aggregate status
    // while logging only the escalating first three failures.
    const backoffErrors: string[] = []
    for (const server of servers) {
      const record = this.backoff.get(server.selector)
      if (record && record.consecutiveFailures > 0 && record.lastError) {
        backoffErrors.push(`${server.name}: ${record.lastError}`)
      }
    }
    const errorParts = [...new Set([...(discovery.error ? [discovery.error] : []), ...pollErrors, ...backoffErrors])]
    const lastError = errorParts.length > 0 ? clipText(errorParts.join('；'), 300) : null

    const signature = `${entriesSignature(next)}\n${serverStatusSignature(servers, this.backoff)}\n${lastError ?? ''}`
    const previousSignature = this.lastSignature
    const changed = firstPoll
      ? next.length > 0 || servers.length > 0 || lastError !== null
      : signature !== previousSignature
    this.lastSignature = signature
    this.entries = next
    this.previousStates = nextPrevious
    // Only advance the public "last polled" clock when there is something to
    // poll (paired servers or a discovery failure); idle installs keep null.
    if (servers.length > 0 || discovery.error !== null) this.lastPolledAt = now
    this.lastError = lastError
    this.hasPolled = true

    if (changed) this.emitChange(firstPoll ? 'initial-poll' : 'poll')
    else if (lastError !== null) this.emitChange('poll-error')

    if (!firstPoll && fresh.length > 0) {
      try {
        this.onUnreadDone?.(fresh)
      } catch {
        // Notification hooks must never break polling.
      }
    }
  }

  /** Clears the unread flag of one finished remote row. */
  markRead(id: string): boolean {
    const entry = this.entries.find((candidate) => candidate.item.id === id)
    if (!entry || !entry.item.unread) return false
    entry.item.unread = false
    const previous = this.previousStates.get(id)
    if (previous) previous.unread = false
    this.emitChange('read')
    return true
  }

  markAllRead(): boolean {
    let changed = false
    for (const entry of this.entries) {
      if (!entry.item.unread) continue
      entry.item.unread = false
      const previous = this.previousStates.get(entry.item.id)
      if (previous) previous.unread = false
      changed = true
    }
    if (changed) this.emitChange('read-all')
    return changed
  }

  getEntries(): IslandItemView[] {
    const now = this.now()
    return this.entries.map(({ item }) => ({
      ...item,
      elapsedMs: Math.max(0, now - item.startedAt)
    }))
  }

  getCounts(): IslandCounts {
    return countItems(this.entries.map(({ item }) => item))
  }

  getServers(): RemoteServerDescriptor[] {
    return [...this.serverMeta.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ selector, name, id }) => ({ selector, name, id }))
  }

  getStatus(): RemoteMonitorView {
    const servers = [...this.serverMeta.values()].sort((a, b) => a.order - b.order)
    const serverList: RemoteServerStatusView[] = servers.map((server) => {
      const record = this.backoff.get(server.selector)
      const failures = record?.consecutiveFailures ?? 0
      let state: RemoteServerState
      if (failures > 0) state = 'backoff'
      else if (record && record.lastOkAt !== null) state = 'online'
      else state = 'offline'
      const agents = this.entries.filter(
        (entry) => entry.serverKey === server.selector && entry.item.id.startsWith('remote:agent:')
      ).length
      return {
        id: server.id,
        name: server.name,
        state,
        consecutiveFailures: failures,
        nextRetryAt: record?.nextRetryAt ?? null,
        lastOkAt: record?.lastOkAt ?? null,
        lastError: record?.lastError ?? null,
        agents
      }
    })
    const online = serverList.filter((server) => server.state === 'online').length
    return {
      enabled: this.enabled,
      ok: this.lastError === null,
      servers: serverList.length,
      online,
      backoff: serverList.length - online,
      agents: serverList.reduce((total, server) => total + server.agents, 0),
      bots: this.getRemoteBotCount ? this.getRemoteBotCount() : 0,
      items: this.entries.length,
      lastPolledAt: this.lastPolledAt,
      lastError: this.lastError,
      pollIntervalMs: this.currentDelay.delayMs,
      throttled: this.currentDelay.throttled,
      serverList
    }
  }

  private emitChange(reason: string): void {
    try {
      this.onChange?.(reason)
    } catch {
      // Listener errors must never break polling.
    }
  }
}

function serverStatusSignature(
  servers: readonly ServerMeta[],
  backoff: RemoteBackoffTracker
): string {
  return servers
    .map((server) => {
      const record = backoff.get(server.selector)
      return `${server.selector}|${record?.consecutiveFailures ?? 0}|${record?.nextRetryAt ?? ''}|${record?.lastError ?? ''}`
    })
    .join('\n')
}

function entriesSignature(entries: readonly RemoteEntryInternal[]): string {
  return entries
    .map(
      ({ item }) =>
        `${item.id}|${item.state}|${item.unread}|${item.title}|${item.subtitle ?? ''}|${item.updatedAt}|${item.hostLabel ?? ''}|${item.target?.type ?? ''}|${item.target && 'environment' in item.target ? item.target.environment ?? '' : ''}`
    )
    .join('\n')
}

function sanitizeErrorText(input: unknown): string {
  const text = typeof input === 'string' ? input : input == null ? '' : String(input)
  return clipText(
    text
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '),
    300
  )
}

function describeError(error: unknown): string {
  if (error instanceof OrcaCliError) {
    return clipText(`${error.code}: ${sanitizeErrorText(error.message)}`, 300)
  }
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown }
    if (typeof value.message === 'string' && value.message) return sanitizeErrorText(value.message)
  }
  return sanitizeErrorText(error ?? '未知错误') || '未知错误'
}
