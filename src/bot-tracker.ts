// Orca Bot tracking through the read-only local `orca` CLI.
//
// Polls, for every non-paused bot:
//   * `orca bot chats --bot <name> --json`  -> active Bot conversations;
//   * `orca bot item list --bot <name> --json` -> open items, including
//     `Needs you` (mapped to `blocked`), `In progress` (working) and `Waiting`.
//
// Only read-only subcommands are ever invoked. Errors are surfaced through the
// monitor status (`lastError`) instead of throwing, so a missing or failing CLI
// never breaks the island.
//
// Adaptive polling: when the island is hidden AND Orca is in the foreground,
// the interval slows from `baseIntervalMs` (15 s) to `throttledIntervalMs`
// (60 s). Both are configurable and covered by tests.

import {
  OrcaCliError,
  isNeedsYou,
  isValidEnvironmentSelector,
  type BotChat,
  type BotInfo,
  type BotServerInfo,
  type ListItemsOptions,
  type OrcaCliItem
} from './cli'
import { RemoteBackoffTracker } from './remote-tracker'
import { clipText } from './protocol'
import {
  applyBotAvatarFields,
  type BotAvatarRecord,
  type BotAvatarSnapshot
} from './bot-avatar'
import { itemSortRank, countItems } from './agent-tracker'
import {
  type AgentState,
  type BotMonitorView,
  type IslandCounts,
  type IslandItemView,
  type JumpTarget
} from './types'

export const DEFAULT_BOT_POLL_INTERVAL_MS = 15_000
export const DEFAULT_BOT_THROTTLED_INTERVAL_MS = 60_000
export const DEFAULT_ACTIVE_CHAT_WINDOW_MS = 5 * 60_000
export const DEFAULT_MAX_BOTS = 16
export const DEFAULT_MAX_REMOTE_BOTS = 16
export const DEFAULT_BOT_CONCURRENCY = 4
export const DEFAULT_REMOTE_BOT_CONCURRENCY = 3
export const DEFAULT_BOT_ITEM_LIMIT = 50

/** The subset of the CLI wrapper the tracker needs; easy to fake in tests. */
export interface BotCli {
  listBots(): Promise<BotInfo[]>
  listItems(bot: string, options?: ListItemsOptions): Promise<OrcaCliItem[]>
  listChats(bot: string, options?: { all?: boolean; environment?: string }): Promise<BotChat[]>
}

export interface AdaptivePollState {
  /** The floating island is actually on screen right now. */
  islandVisible: boolean
  orcaVisible: boolean
  orcaFocused: boolean
}

export interface BotPollDelay {
  delayMs: number
  throttled: boolean
  /** Why the delay was picked (for tests/logs). */
  reason: 'normal' | 'island-hidden-orca-foreground'
}

export function computeBotPollDelay(
  state: AdaptivePollState,
  baseIntervalMs: number = DEFAULT_BOT_POLL_INTERVAL_MS,
  throttledIntervalMs: number = DEFAULT_BOT_THROTTLED_INTERVAL_MS
): BotPollDelay {
  const base = Math.max(1000, Math.trunc(baseIntervalMs))
  const slow = Math.max(base, Math.trunc(throttledIntervalMs))
  const orcaInForeground = state.orcaVisible && state.orcaFocused
  if (!state.islandVisible && orcaInForeground) {
    return { delayMs: slow, throttled: true, reason: 'island-hidden-orca-foreground' }
  }
  return { delayMs: base, throttled: false, reason: 'normal' }
}

const FUTURE_ACTIVITY_SKEW_MS = 60_000

/** A chat is actively working when it is unclosed (Home chats included), has a
 *  pending request (`lastAsked` non-empty), the bot has not replied yet
 *  (`lastSaid` null/empty), and its last activity is recent enough. A chat
 *  whose silent reply (`NO_REPLY`) left no `lastSaid` but whose
 *  `lastActivityAt` is older than `windowMs` must not stay `working` forever.
 *  Closed chats and completed chats are never active. */
export function isActiveBotChat(chat: BotChat, now?: number, windowMs?: number): boolean {
  if (chat.closed) return false
  if (typeof chat.lastAsked !== 'string' || chat.lastAsked.trim() === '') return false
  if (typeof chat.lastSaid === 'string' && chat.lastSaid.trim() !== '') return false
  const lastActivityAt = chat.lastActivityAt
  if (
    typeof lastActivityAt !== 'number' ||
    !Number.isFinite(lastActivityAt) ||
    lastActivityAt <= 0
  ) {
    return false
  }
  const current = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const window =
    typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs >= 0
      ? windowMs
      : DEFAULT_ACTIVE_CHAT_WINDOW_MS
  const age = current - lastActivityAt
  return age >= -FUTURE_ACTIVITY_SKEW_MS && age <= window
}

function botItemState(item: OrcaCliItem): AgentState | null {
  if (isNeedsYou(item)) return 'blocked'
  switch (item.status) {
    case 'in_progress':
      return 'working'
    case 'waiting':
      return 'waiting'
    default:
      return null
  }
}

function itemTarget(
  botName: string,
  item: OrcaCliItem,
  homeChatId: string | null,
  environment?: string
): JumpTarget | undefined {
  const chatId = item.chat?.id || homeChatId
  if (!chatId) return undefined
  return {
    type: 'bot_chat',
    bot: botName,
    chatId,
    ...(environment ? { environment } : {})
  }
}

interface BotEntryInternal {
  item: IslandItemView
  /** Fingerprint used to detect a changed question on an existing Needs you item. */
  fingerprint: string
  /** True for a paired Remote Orca Server bot row. */
  remote: boolean
}

interface BotPollResult {
  entries: BotEntryInternal[]
  errors: string[]
  chatsOk: boolean
  itemsOk: boolean
}

interface RemoteBotTask {
  bot: BotInfo
  selector: string
  serverName: string
}

export interface BotAvatarResolver {
  refresh(): Promise<BotAvatarSnapshot>
  /** Optional synchronous view of the latest session refresh (BotAvatarStore). */
  getSnapshot?(): BotAvatarSnapshot
}

export interface BotTrackerOptions {
  cli: BotCli
  /** Optional local avatar resolver; refreshed once per Bot poll. */
  avatars?: BotAvatarResolver
  now?: () => number
  log?: (message: string) => void
  /** Fires after entries or monitor status changed. */
  onChange?: (reason: string) => void
  /** Fires for each newly observed Needs you item after the first poll. */
  onNeedsYou?: (items: IslandItemView[]) => void
  /** Initial enabled state (default true). */
  enabled?: boolean
  baseIntervalMs?: number
  throttledIntervalMs?: number
  activeChatWindowMs?: number
  maxBots?: number
  /** Separate quota for paired remote bots so they never crowd out local bots. */
  maxRemoteBots?: number
  /** Bounded concurrency for local bots (default 4). */
  concurrency?: number
  /** Bounded concurrency for remote bots (default 3). */
  remoteConcurrency?: number
  /** Enable polling paired remote bots (default true; `enableRemoteMonitor`). */
  enableRemoteMonitor?: boolean
  remoteBackoffBaseMs?: number
  remoteBackoffMaxMs?: number
  itemLimit?: number
  /** Initial adaptive state; defaults to island visible, Orca focused. */
  adaptive?: AdaptivePollState
  /** Test seam for timers; defaults to global setTimeout/clearTimeout. */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export class BotTracker {
  private readonly cli: BotCli
  private readonly avatars: BotAvatarResolver | undefined
  private avatarSnapshot: BotAvatarSnapshot | null = null
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly onChange: ((reason: string) => void) | undefined
  private readonly onNeedsYou: ((items: IslandItemView[]) => void) | undefined
  private readonly baseIntervalMs: number
  private readonly throttledIntervalMs: number
  private readonly activeChatWindowMs: number
  private readonly maxBots: number
  private readonly maxRemoteBots: number
  private readonly localConcurrency: number
  private readonly remoteConcurrency: number
  private readonly remoteBackoff: RemoteBackoffTracker
  private readonly itemLimit: number
  private readonly setTimerFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimerFn: (timer: ReturnType<typeof setTimeout>) => void

  private enabled: boolean
  private remoteEnabled: boolean
  private started = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private adaptive: AdaptivePollState
  private polling = false
  private pendingPoll = false
  private inflight: Promise<void> | null = null

  private entries: BotEntryInternal[] = []
  private previousNeedsYou = new Map<string, string>()
  private hasPolled = false
  private lastPolledAt: number | null = null
  private lastError: string | null = null
  private lastBotCount = 0
  private lastRemoteBotCount = 0
  private knownRemoteServers: BotServerInfo[] = []
  private currentDelay: BotPollDelay
  private pollErrorCount = 0

  constructor(options: BotTrackerOptions) {
    this.cli = options.cli
    this.avatars = options.avatars
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => {})
    this.onChange = options.onChange
    this.onNeedsYou = options.onNeedsYou
    this.enabled = options.enabled ?? true
    this.baseIntervalMs = options.baseIntervalMs ?? DEFAULT_BOT_POLL_INTERVAL_MS
    this.throttledIntervalMs = options.throttledIntervalMs ?? DEFAULT_BOT_THROTTLED_INTERVAL_MS
    this.activeChatWindowMs = options.activeChatWindowMs ?? DEFAULT_ACTIVE_CHAT_WINDOW_MS
    this.maxBots = options.maxBots ?? DEFAULT_MAX_BOTS
    this.maxRemoteBots = options.maxRemoteBots ?? DEFAULT_MAX_REMOTE_BOTS
    this.localConcurrency = options.concurrency ?? DEFAULT_BOT_CONCURRENCY
    this.remoteConcurrency = options.remoteConcurrency ?? DEFAULT_REMOTE_BOT_CONCURRENCY
    this.remoteBackoff = new RemoteBackoffTracker(
      options.remoteBackoffBaseMs,
      options.remoteBackoffMaxMs
    )
    this.remoteEnabled = options.enableRemoteMonitor ?? true
    this.itemLimit = options.itemLimit ?? DEFAULT_BOT_ITEM_LIMIT
    this.setTimerFn = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimerFn = options.clearTimer ?? ((timer) => clearTimeout(timer))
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

  /** Starts the polling loop (does nothing while disabled). */
  start(): void {
    if (this.started) return
    this.started = true
    if (!this.enabled) return
    this.pollAndReschedule()
  }

  /** Stops the loop and clears any pending timer. */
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
      this.avatarSnapshot = null
      this.previousNeedsYou.clear()
      this.hasPolled = false
      this.lastError = null
      this.lastPolledAt = null
      this.lastBotCount = 0
      this.lastRemoteBotCount = 0
      this.remoteBackoff.reset()
      this.emitChange('disabled')
      return
    }
    this.emitChange('enabled')
    if (this.started && this.timer === null) this.pollAndReschedule()
  }

  /** Enables/disables paired remote bot polling (`enableRemoteMonitor`). */
  setRemoteMonitorEnabled(enabled: boolean): void {
    if (this.remoteEnabled === enabled) return
    this.remoteEnabled = enabled
    if (!enabled) {
      const removedIds: string[] = []
      this.entries = this.entries.filter((entry) => {
        if (!entry.remote) return true
        removedIds.push(entry.item.id)
        return false
      })
      for (const id of removedIds) this.previousNeedsYou.delete(id)
      this.remoteBackoff.reset()
      this.lastRemoteBotCount = 0
      this.emitChange('remote-disabled')
      return
    }
    this.emitChange('remote-enabled')
    if (this.started && this.enabled) void this.pollNow()
  }

  /** Remote server descriptors discovered from the latest `bot list` poll. */
  getRemoteServers(): BotServerInfo[] {
    return this.knownRemoteServers.map((server) => ({ ...server }))
  }

  /** Updates adaptive inputs and reschedules the timer when necessary. */
  setAdaptiveState(state: AdaptivePollState): void {
    const next: AdaptivePollState = {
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
    const changed = delay.delayMs !== this.currentDelay.delayMs || delay.throttled !== this.currentDelay.throttled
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

  private computeDelay(): BotPollDelay {
    return computeBotPollDelay(this.adaptive, this.baseIntervalMs, this.throttledIntervalMs)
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
        this.log(`Bot 轮询失败：${describeError(error)}`)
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

  private async doPoll(): Promise<void> {
    const now = this.now()
    this.currentDelay = this.computeDelay()
    if (!this.enabled) return

    let bots: BotInfo[]
    try {
      bots = await this.cli.listBots()
    } catch (error) {
      this.pollErrorCount += 1
      this.lastError = describeError(error)
      this.log(`orca bot list 失败：${this.lastError}`)
      this.emitChange('poll-error')
      return
    }

    if (this.avatars) {
      try {
        this.avatarSnapshot = await this.avatars.refresh()
      } catch {
        this.log('Bot 头像刷新失败，已忽略')
      }
    } else {
      this.avatarSnapshot = null
    }

    // Remember remote server descriptors for RemoteTracker discovery
    // (deduped by selector).
    const knownServers: BotServerInfo[] = []
    const seenServers = new Set<string>()
    for (const bot of bots) {
      if (!bot.remote || !bot.server) continue
      const selector = (bot.server.on || bot.server.name || '').trim()
      if (!selector || seenServers.has(selector)) continue
      seenServers.add(selector)
      knownServers.push({
        name: bot.server.name || selector,
        on: bot.server.on || selector
      })
    }
    this.knownRemoteServers = knownServers

    // Local and remote bots keep independent quotas so neither crowds out the
    // other. Remote bots are skipped entirely while `enableRemoteMonitor` is off.
    const localBots = bots.filter((bot) => !bot.remote && !bot.paused).slice(0, this.maxBots)
    const remoteCandidates = this.remoteEnabled
      ? bots.filter((bot) => bot.remote && !bot.paused && bot.server).slice(0, this.maxRemoteBots)
      : []
    const errors: string[] = []
    const remoteEligible: RemoteBotTask[] = []
    for (const bot of remoteCandidates) {
      const server = bot.server
      const selector = (server?.on || server?.name || '').trim()
      if (!server || !selector || !isValidEnvironmentSelector(selector)) {
        errors.push(`${bot.name}: 无效的远程服务器选择器`)
        continue
      }
      remoteEligible.push({ bot, selector, serverName: server.name || selector })
    }
    const remoteTasks = remoteEligible.filter(
      (task) => !this.remoteBackoff.shouldSkip(task.selector, now)
    )
    this.lastRemoteBotCount = remoteEligible.length

    const localTaskFns = localBots.map((bot) => () => this.pollBot(bot, undefined, now))
    const remoteTaskFns = remoteTasks.map((task) => () => this.pollBot(task.bot, task.selector, now))
    // Bounded concurrency (default 4 local / 3 remote). Local bots always run
    // to completion before remote bots, so a stalled/offline remote server can
    // never hold back or delay local bot polling.
    const gate = createConcurrencyGate(this.localConcurrency)
    const localResults = await runTaskPool(localTaskFns, this.localConcurrency, gate)
    const remoteResults = await runTaskPool(remoteTaskFns, this.remoteConcurrency, gate)

    const next: BotEntryInternal[] = []
    for (const result of localResults) {
      errors.push(...result.errors)
      next.push(...result.entries)
    }

    const serverOutcomes = new Map<
      string,
      { ok: number; failed: number; lastError: string | null; name: string }
    >()
    remoteTasks.forEach((task, index) => {
      const result = remoteResults[index]
      errors.push(...result.errors)
      next.push(...result.entries)
      const outcome = serverOutcomes.get(task.selector) ?? {
        ok: 0,
        failed: 0,
        lastError: null as string | null,
        name: task.serverName
      }
      if (result.chatsOk) outcome.ok += 1
      else {
        outcome.failed += 1
        outcome.lastError = outcome.lastError ?? result.errors[0] ?? null
      }
      if (result.itemsOk) outcome.ok += 1
      else {
        outcome.failed += 1
        outcome.lastError = outcome.lastError ?? result.errors[0] ?? null
      }
      serverOutcomes.set(task.selector, outcome)
    })
    for (const [selector, outcome] of serverOutcomes) {
      if (outcome.failed > 0) {
        const failure = this.remoteBackoff.recordFailure(
          selector,
          now,
          outcome.lastError ?? '远程 Bot 轮询失败'
        )
        if (failure.shouldLog) {
          this.log(
            `远程 Bot 服务器 ${outcome.name} 轮询失败（连续 ${failure.failures} 次，${Math.round(failure.delayMs / 1000)} 秒后重试）：${outcome.lastError ?? ''}`
          )
        }
      } else if (outcome.ok > 0) {
        this.remoteBackoff.recordSuccess(selector, now)
      }
    }

    // Sort by the shared item priority, then id for stable output.
    next.sort((a, b) => {
      const rank = itemSortRank(a.item) - itemSortRank(b.item)
      if (rank !== 0) return rank
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0
    })

    const signature = entriesSignature(next)
    const previousSignature = entriesSignature(this.entries)
    const changed = !this.hasPolled || signature !== previousSignature
    this.entries = next
    this.lastBotCount = localBots.length + remoteEligible.length
    this.lastPolledAt = now
    this.lastError = errors.length > 0 ? errors.join('；') : null
    this.pollErrorCount = errors.length > 0 ? this.pollErrorCount + 1 : 0

    // Notify only for Needs you items that were not present (or changed) before.
    const currentNeedsYou = new Map<string, string>()
    const fresh: IslandItemView[] = []
    for (const entry of next) {
      if (entry.item.state !== 'blocked') continue
      currentNeedsYou.set(entry.item.id, entry.fingerprint)
      if (this.hasPolled && this.previousNeedsYou.get(entry.item.id) !== entry.fingerprint) {
        fresh.push(entry.item)
      }
    }
    this.previousNeedsYou = currentNeedsYou
    const firstPoll = !this.hasPolled
    this.hasPolled = true

    if (changed) this.emitChange(firstPoll ? 'initial-poll' : 'poll')
    else if (this.lastError !== null) this.emitChange('poll-error')

    if (!firstPoll && fresh.length > 0) {
      try {
        this.onNeedsYou?.(fresh)
      } catch {
        // Notification hooks must never break polling.
      }
    }
  }

  private async pollBot(
    bot: BotInfo,
    environment: string | undefined,
    now: number
  ): Promise<BotPollResult> {
    const entries: BotEntryInternal[] = []
    const errors: string[] = []
    let chatsOk = true
    let itemsOk = true

    let chats: BotChat[] = []
    try {
      chats = environment
        ? await this.cli.listChats(bot.name, { environment })
        : await this.cli.listChats(bot.name)
    } catch (error) {
      chatsOk = false
      errors.push(`${bot.name}: ${describeError(error)}`)
    }
    const homeChat = chats.find((chat) => chat.home) ?? null

    let items: OrcaCliItem[] = []
    try {
      items = await this.cli.listItems(
        bot.name,
        environment ? { limit: this.itemLimit, environment } : { limit: this.itemLimit }
      )
    } catch (error) {
      itemsOk = false
      errors.push(`${bot.name}: ${describeError(error)}`)
    }

    const itemChatIds = new Set<string>()
    for (const item of items) {
      const state = botItemState(item)
      if (!state) continue
      if (item.chat?.id) itemChatIds.add(item.chat.id)
      const entry = this.buildItemEntry(bot, item, state, homeChat, now, environment)
      if (entry) entries.push(entry)
    }

    if (chatsOk) {
      for (const chat of chats) {
        if (itemChatIds.has(chat.id)) continue
        if (!isActiveBotChat(chat, now, this.activeChatWindowMs)) continue
        entries.push(this.buildChatEntry(bot, chat, now, environment))
      }
    }

    return { entries, errors, chatsOk, itemsOk }
  }

  private buildItemEntry(
    bot: BotInfo,
    item: OrcaCliItem,
    state: AgentState,
    homeChat: BotChat | null,
    now: number,
    environment?: string
  ): BotEntryInternal | null {
    const title = clipText(
      item.title || item.question || `${bot.name} 事项 #${item.number}`,
      200
    )
    const target = itemTarget(bot.name, item, homeChat?.id ?? null, environment)
    const question = clipText(item.question ?? item.description ?? '', 400)
    const serverName = bot.server?.name || bot.server?.on || environment || ''
    const remotePrefix = environment ? `远程 ${clipText(serverName, 120)} · ` : ''
    const id = environment
      ? `bot:item:${environment}:${bot.name}:${item.number}`
      : `bot:item:${bot.name}:${item.number}`
    const baseView: IslandItemView = {
      id,
      kind: 'bot',
      source: 'bot_item',
      state,
      unread: false,
      title,
      subtitle: `${remotePrefix}Bot · ${bot.name} · #${item.number}`,
      agent: bot.agent || undefined,
      startedAt: item.createdAt ?? item.updatedAt ?? now,
      updatedAt: item.updatedAt || now,
      elapsedMs: 0,
      ...(target ? { target } : {}),
      ...(question ? { question } : {}),
      botName: bot.name,
      itemNumber: item.number,
      ...(environment ? { hostLabel: clipText(serverName, 120) } : {})
    }
    const view = applyBotAvatarFields(baseView, this.avatarFor(bot))
    const fingerprint = `${state}|${item.updatedAt}|${question}|${item.rawStatus}`
    return { item: view, fingerprint, remote: Boolean(environment) }
  }

  private buildChatEntry(
    bot: BotInfo,
    chat: BotChat,
    now: number,
    environment?: string
  ): BotEntryInternal {
    const title = clipText(chat.title || '未命名 Bot 会话', 200)
    const serverName = bot.server?.name || bot.server?.on || environment || ''
    const remotePrefix = environment ? `远程 ${clipText(serverName, 120)} · ` : ''
    const id = environment
      ? `bot:chat:${environment}:${bot.name}:${chat.id}`
      : `bot:chat:${bot.name}:${chat.id}`
    const baseView: IslandItemView = {
      id,
      kind: 'bot',
      source: 'bot_chat',
      state: 'working',
      unread: false,
      title,
      subtitle: `${remotePrefix}Bot 会话 · ${bot.name}`,
      agent: bot.agent || undefined,
      startedAt: chat.lastActivityAt ?? now,
      updatedAt: chat.lastActivityAt ?? now,
      elapsedMs: 0,
      target: {
        type: 'bot_chat',
        bot: bot.name,
        chatId: chat.id,
        ...(environment ? { environment } : {})
      },
      botName: bot.name,
      ...(environment ? { hostLabel: clipText(serverName, 120) } : {})
    }
    const view = applyBotAvatarFields(baseView, this.avatarFor(bot))
    return {
      item: view,
      fingerprint: `working|${chat.lastActivityAt ?? 0}`,
      remote: Boolean(environment)
    }
  }

  private avatarFor(bot: BotInfo): BotAvatarRecord | undefined {
    // Remote bots never read the local `~/.orca/bots` folder; they fall back
    // directly to their original Coding Agent brand icon in the worker.
    if (bot.remote) return undefined
    if (!this.avatarSnapshot) return undefined
    return this.avatarSnapshot.byId.get(bot.id) ?? this.avatarSnapshot.byName.get(bot.name)
  }

  /** Latest avatar lookup snapshot from the last successful Bot poll, if any. */
  getAvatarSnapshot(): BotAvatarSnapshot | null {
    return this.avatarSnapshot
  }

  /** Validated raster avatar data URIs from the latest Bot poll (key -> URI). */
  getAvatarDataUris(): Record<string, string> {
    const source = this.avatarSnapshot?.dataUris ?? {}
    const out: Record<string, string> = {}
    for (const [key, uri] of Object.entries(source)) out[key] = uri
    return out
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

  getStatus(): BotMonitorView {
    return {
      enabled: this.enabled,
      ok: this.lastError === null,
      bots: this.lastBotCount,
      remoteBots: this.lastRemoteBotCount,
      needsYou: this.entries.filter(({ item }) => item.state === 'blocked' || item.state === 'waiting').length,
      items: this.entries.length,
      lastPolledAt: this.lastPolledAt,
      lastError: this.lastError,
      pollIntervalMs: this.currentDelay.delayMs,
      throttled: this.currentDelay.throttled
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

function entriesSignature(entries: readonly BotEntryInternal[]): string {
  return entries
    .map(
      ({ item }) =>
        `${item.id}|${item.state}|${item.title}|${item.question ?? ''}|${item.updatedAt}|${item.target?.type ?? ''}|${item.target && 'chatId' in item.target ? item.target.chatId : ''}|${item.target && 'environment' in item.target ? item.target.environment ?? '' : ''}|${item.hostLabel ?? ''}|${item.avatarKey ?? ''}|${item.avatarBg ?? ''}|${item.avatarEmoji ?? ''}`
    )
    .join('\n')
}

function createConcurrencyGate(limit: number): () => Promise<() => void> {
  const max = Math.max(1, Math.trunc(limit))
  let active = 0
  const queue: Array<() => void> = []
  return () =>
    new Promise<() => void>((resolve) => {
      const start = (): void => {
        active += 1
        let released = false
        resolve(() => {
          if (released) return
          released = true
          active -= 1
          const next = queue.shift()
          if (next) next()
        })
      }
      if (active < max) start()
      else queue.push(start)
    })
}

async function runTaskPool<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
  gate: () => Promise<() => void>
): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  const limit = Math.max(1, Math.min(Math.trunc(concurrency), tasks.length || 1))
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= tasks.length) return
      const release = await gate()
      try {
        results[index] = await tasks[index]()
      } finally {
        release()
      }
    }
  })
  await Promise.all(workers)
  return results
}

function describeError(error: unknown): string {
  if (error instanceof OrcaCliError) return clipText(`${error.code}: ${error.message}`, 300)
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown }
    if (typeof value.message === 'string' && value.message) return clipText(value.message, 300)
  }
  return clipText(String(error ?? '未知错误'), 300)
}
