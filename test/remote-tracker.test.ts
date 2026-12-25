import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_POLL_INTERVAL_MS,
  DEFAULT_REMOTE_THROTTLED_INTERVAL_MS,
  RemoteBackoffTracker,
  RemoteTracker,
  computeRemoteBackoffDelay,
  computeRemotePollDelay,
  mapRemoteAgentState,
  projectRemoteWorktree,
  type RemoteCli
} from '../src/remote-tracker'
import type {
  BotInfo,
  OrcaEnvironment,
  OrcaRemoteAgent,
  OrcaRemoteWorktree
} from '../src/cli'
import type { IslandItemView } from '../src/types'

const T0 = 1_700_000_000_000

function env(id: string, name: string): OrcaEnvironment {
  return { id, name, hostPlatform: 'linux', runtimeId: `rt-${id}`, endpoints: [] }
}

function agent(partial: Partial<OrcaRemoteAgent> = {}): OrcaRemoteAgent {
  return {
    paneKey: 'pane-1',
    address: 'term_1',
    state: 'working',
    agentType: 'claude',
    displayName: null,
    conversationName: '登录页任务',
    taskTitle: '实现登录页',
    orcaSessionId: 'sess-1',
    ...partial
  }
}

function worktree(partial: Partial<OrcaRemoteWorktree> = {}): OrcaRemoteWorktree {
  return {
    worktreeId: 'wt-1',
    displayName: 'feature/login',
    repo: 'app',
    path: '/srv/app',
    branch: 'feature/login',
    status: 'active',
    workspaceStatus: 'in-progress',
    sidebarStatus: 'active',
    unread: false,
    lastActivityAt: T0,
    liveTerminalCount: 1,
    environment: { id: 'env-a', name: 'remote-a' },
    agents: [],
    ...partial
  }
}

type MaybeAsync<T> = T | (() => T | Promise<T>)

interface FakeRemoteCli extends RemoteCli {
  environments: MaybeAsync<OrcaEnvironment[]>
  worktrees: Record<string, MaybeAsync<OrcaRemoteWorktree[]>>
  bots?: BotInfo[]
  calls: { environments: number; bots: number; worktrees: string[] }
}

function makeCli(): FakeRemoteCli {
  const cli: FakeRemoteCli = {
    environments: [],
    worktrees: {},
    calls: { environments: 0, bots: 0, worktrees: [] },
    async listEnvironments() {
      cli.calls.environments += 1
      return typeof cli.environments === 'function' ? await cli.environments() : cli.environments
    },
    async listWorktreePs(selector) {
      cli.calls.worktrees.push(selector)
      const value = cli.worktrees[selector] ?? []
      return typeof value === 'function' ? await value() : value
    },
    async listBots() {
      cli.calls.bots += 1
      return cli.bots ?? []
    }
  }
  return cli
}

function makeTracker(
  cli: FakeRemoteCli,
  options: Partial<ConstructorParameters<typeof RemoteTracker>[0]> = {}
) {
  const nowRef = { value: T0 }
  const changes: string[] = []
  const notified: IslandItemView[][] = []
  const logs: string[] = []
  const tracker = new RemoteTracker({
    cli,
    now: () => nowRef.value,
    log: (message) => logs.push(message),
    onChange: (reason) => changes.push(reason),
    onUnreadDone: (items) => notified.push(items),
    baseIntervalMs: 15_000,
    throttledIntervalMs: 60_000,
    recentWindowMs: 5 * 60_000,
    ...options
  })
  return { tracker, nowRef, changes, notified, logs }
}

describe('remote poll delay and backoff helpers', () => {
  it('throttles only while the island is hidden and Orca is visible and focused', () => {
    expect(computeRemotePollDelay({ islandVisible: true, orcaVisible: true, orcaFocused: true })).toEqual({
      delayMs: DEFAULT_REMOTE_POLL_INTERVAL_MS,
      throttled: false,
      reason: 'normal'
    })
    expect(computeRemotePollDelay({ islandVisible: false, orcaVisible: true, orcaFocused: true })).toEqual({
      delayMs: DEFAULT_REMOTE_THROTTLED_INTERVAL_MS,
      throttled: true,
      reason: 'island-hidden-orca-foreground'
    })
    expect(
      computeRemotePollDelay({ islandVisible: false, orcaVisible: false, orcaFocused: true }).throttled
    ).toBe(false)
    expect(
      computeRemotePollDelay({ islandVisible: false, orcaVisible: true, orcaFocused: false }).throttled
    ).toBe(false)
    expect(
      computeRemotePollDelay({ islandVisible: true, orcaVisible: true, orcaFocused: true }, 10, 5).delayMs
    ).toBe(1000)
  })

  it('backs off 30s -> 60s -> 120s cap', () => {
    expect(computeRemoteBackoffDelay(1)).toBe(30_000)
    expect(computeRemoteBackoffDelay(2)).toBe(60_000)
    expect(computeRemoteBackoffDelay(3)).toBe(120_000)
    expect(computeRemoteBackoffDelay(4)).toBe(120_000)
    expect(computeRemoteBackoffDelay(99)).toBe(120_000)
    expect(computeRemoteBackoffDelay(0)).toBe(30_000)
    expect(computeRemoteBackoffDelay(1, 5_000, 12_000)).toBe(5_000)
    expect(computeRemoteBackoffDelay(5, 5_000, 12_000)).toBe(12_000)
  })

  it('tracks per-server backoff, logs only escalating failures and resets on success', () => {
    const backoff = new RemoteBackoffTracker(30_000, 120_000)
    expect(backoff.shouldSkip('a', T0)).toBe(false)
    expect(backoff.recordFailure('a', T0, 'down')).toEqual({
      delayMs: 30_000,
      failures: 1,
      shouldLog: true
    })
    expect(backoff.shouldSkip('a', T0 + 29_999)).toBe(true)
    expect(backoff.shouldSkip('a', T0 + 30_000)).toBe(false)
    expect(backoff.shouldSkip('b', T0)).toBe(false)

    expect(backoff.recordFailure('a', T0 + 30_000, 'down').shouldLog).toBe(true)
    expect(backoff.recordFailure('a', T0 + 90_000, 'down')).toEqual({
      delayMs: 120_000,
      failures: 3,
      shouldLog: true
    })
    expect(backoff.recordFailure('a', T0 + 210_000, 'down')).toEqual({
      delayMs: 120_000,
      failures: 4,
      shouldLog: false
    })
    expect(backoff.get('a')).toMatchObject({ consecutiveFailures: 4, lastError: 'down' })

    backoff.recordSuccess('a', T0 + 400_000)
    expect(backoff.get('a')).toMatchObject({
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastOkAt: T0 + 400_000,
      lastError: null
    })
    expect(backoff.shouldSkip('a', T0 + 400_000)).toBe(false)

    backoff.recordFailure('b', T0, 'x')
    backoff.prune(['a'])
    expect(backoff.get('b')).toBeUndefined()
    backoff.reset()
    expect(backoff.get('a')).toBeUndefined()
  })
})

describe('remote state mapping and projection', () => {
  it('maps remote agent/workspace state names', () => {
    expect(mapRemoteAgentState('working')).toBe('working')
    expect(mapRemoteAgentState('in_progress')).toBe('working')
    expect(mapRemoteAgentState('permission')).toBe('blocked')
    expect(mapRemoteAgentState('blocked')).toBe('blocked')
    expect(mapRemoteAgentState('waiting')).toBe('waiting')
    expect(mapRemoteAgentState('done')).toBe('done')
    expect(mapRemoteAgentState('failed')).toBe('failed')
    expect(mapRemoteAgentState('idle')).toBeNull()
    expect(mapRemoteAgentState(undefined)).toBeNull()
  })

  it('projects an active working agent with server labels and an environment target', () => {
    const items = projectRemoteWorktree(
      worktree({ agents: [agent({ paneKey: 'pane-1', address: 'term_1' })] }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'remote:agent:remote-a:pane-1',
      state: 'working',
      title: '实现登录页',
      hostLabel: 'remote-a',
      agent: 'claude',
      workspaceId: 'wt-1',
      workspaceName: 'feature/login',
      terminalId: 'term_1',
      sessionId: 'sess-1',
      target: {
        type: 'terminal',
        terminalId: 'term_1',
        workspaceId: 'wt-1',
        environment: 'remote-a'
      }
    })
    expect(items[0].subtitle).toContain('远程 remote-a')
    expect(items[0].subtitle).toContain('feature/login')
  })

  it('maps workspace permission/waiting alerts and agent states to blocked/waiting', () => {
    const blocked = projectRemoteWorktree(
      worktree({ status: 'permission', agents: [agent({ state: 'working' })] }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(blocked[0].state).toBe('blocked')

    const waiting = projectRemoteWorktree(
      worktree({ status: 'waiting', agents: [agent({ state: 'working' })] }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(waiting[0].state).toBe('waiting')

    const agentWaiting = projectRemoteWorktree(
      worktree({ agents: [agent({ state: 'waiting' })] }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(agentWaiting[0].state).toBe('waiting')

    const agentBlocked = projectRemoteWorktree(
      worktree({ agents: [agent({ state: 'blocked' })] }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(agentBlocked[0].state).toBe('blocked')
  })

  it('filters inactive no-agent zombie worktrees and old inactive history', () => {
    expect(
      projectRemoteWorktree(
        worktree({ status: 'inactive', sidebarStatus: 'inactive', agents: [], lastActivityAt: T0 }),
        'remote-a',
        'remote-a',
        T0
      )
    ).toEqual([])
    expect(
      projectRemoteWorktree(
        worktree({
          status: 'inactive',
          sidebarStatus: 'inactive',
          agents: [agent({ state: 'done' })],
          lastActivityAt: T0 - 3_600_000
        }),
        'remote-a',
        'remote-a',
        T0
      )
    ).toEqual([])
  })

  it('keeps recently active inactive done agents and unread completions', () => {
    const recent = projectRemoteWorktree(
      worktree({
        status: 'inactive',
        sidebarStatus: 'inactive',
        agents: [agent({ state: 'done' })],
        lastActivityAt: T0 - 60_000
      }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(recent).toHaveLength(1)
    expect(recent[0]).toMatchObject({ state: 'done', recent: true, unreadFromSource: false })

    const unreadWorktree = projectRemoteWorktree(
      worktree({
        status: 'inactive',
        sidebarStatus: 'inactive',
        agents: [],
        unread: true,
        lastActivityAt: T0 - 86_400_000
      }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(unreadWorktree).toHaveLength(1)
    expect(unreadWorktree[0]).toMatchObject({
      id: 'remote:workspace:remote-a:wt-1',
      state: 'done',
      unreadFromSource: true,
      hostLabel: 'remote-a',
      target: { type: 'workspace', workspaceId: 'wt-1', environment: 'remote-a' }
    })
    expect(unreadWorktree[0].subtitle).toContain('远程 remote-a')
  })

  it('projects an active workspace with no agents as a working workspace row', () => {
    const items = projectRemoteWorktree(
      worktree({ agents: [], liveTerminalCount: 1 }),
      'remote-a',
      'remote-a',
      T0
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'remote:workspace:remote-a:wt-1',
      state: 'working',
      target: { type: 'workspace', workspaceId: 'wt-1', environment: 'remote-a' }
    })
  })
})

describe('RemoteTracker discovery and polling', () => {
  it('discovers paired servers and merges bot server entries without duplicates', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a'), env('env-b', 'remote-b'), env('bad/id', 'bad/name')]
    cli.worktrees = {
      'remote-a': [worktree({ worktreeId: 'wt-a', agents: [agent({ paneKey: 'pane-a', state: 'working' })] })],
      'remote-b': [worktree({ worktreeId: 'wt-b', environment: { id: 'env-b', name: 'remote-b' }, agents: [agent({ paneKey: 'pane-b', state: 'blocked' })] })],
      'remote-c': [worktree({ worktreeId: 'wt-c', environment: { id: '', name: 'remote-c' }, agents: [agent({ paneKey: 'pane-c', state: 'waiting' })] })]
    }
    const { tracker } = makeTracker(cli, {
      discoverBotServers: async () => [
        { name: 'remote-b', on: 'remote-b' },
        { name: 'remote-c', on: 'remote-c' },
        { name: 'bad/selector', on: 'bad/selector' }
      ],
      getRemoteBotCount: () => 4
    })
    await tracker.pollNow()
    expect(cli.calls.worktrees).toEqual(['remote-a', 'remote-b', 'remote-c'])
    expect(tracker.getServers().map((server) => server.selector)).toEqual(['remote-a', 'remote-b', 'remote-c'])
    const status = tracker.getStatus()
    expect(status).toMatchObject({
      enabled: true,
      ok: true,
      servers: 3,
      online: 3,
      backoff: 0,
      agents: 3,
      bots: 4,
      items: 3,
      lastPolledAt: T0
    })
    expect(status.serverList.map((server) => server.name)).toEqual(['remote-a', 'remote-b', 'remote-c'])
    expect(tracker.getEntries().map((item) => `${item.hostLabel}:${item.state}`).sort()).toEqual([
      'remote-a:working',
      'remote-b:blocked',
      'remote-c:waiting'
    ])
  })

  it('falls back to `bot list` server entries for discovery and caps servers', async () => {
    const cli = makeCli()
    cli.environments = []
    cli.bots = [
      { id: 'b1', name: 'RemoteBot', agent: 'claude', paused: false, remote: true, server: { name: 'remote-a', on: 'remote-a' } },
      { id: 'b2', name: 'LocalBot', agent: 'claude', paused: false, remote: false }
    ]
    cli.worktrees = { 'remote-a': [worktree({ agents: [agent()] })] }
    const { tracker } = makeTracker(cli)
    await tracker.pollNow()
    expect(cli.calls.bots).toBe(1)
    expect(cli.calls.worktrees).toEqual(['remote-a'])
    expect(tracker.getStatus().servers).toBe(1)

    const cappedCli = makeCli()
    cappedCli.environments = [env('e1', 's1'), env('e2', 's2'), env('e3', 's3')]
    const { tracker: capped } = makeTracker(cappedCli, { maxServers: 2 })
    await capped.pollNow()
    expect(capped.getStatus().servers).toBe(2)
    expect(cappedCli.calls.worktrees).toEqual(['s1', 's2'])
  })

  it('applies adaptive intervals and exposes throttled status', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    cli.worktrees = { 'remote-a': [worktree({ agents: [agent()] })] }
    const { tracker, changes } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getStatus()).toMatchObject({ pollIntervalMs: 15_000, throttled: false })
    tracker.setAdaptiveState({ islandVisible: false, orcaVisible: true, orcaFocused: true })
    expect(tracker.getStatus()).toMatchObject({ pollIntervalMs: 60_000, throttled: true })
    expect(changes).toContain('adaptive')
  })

  it('backs off an offline server independently without disturbing healthy servers', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a'), env('env-b', 'remote-b')]
    let remoteAOk = false
    cli.worktrees = {
      'remote-a': async () => {
        if (!remoteAOk) throw new Error('remote-a unreachable')
        return [worktree({ worktreeId: 'wt-a', agents: [agent({ paneKey: 'pane-a', state: 'done' })] })]
      },
      'remote-b': [worktree({ worktreeId: 'wt-b', agents: [agent({ paneKey: 'pane-b', state: 'working' })] })]
    }
    const { tracker, nowRef, logs } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getEntries().map((item) => item.id)).toEqual(['remote:agent:remote-b:pane-b'])
    let status = tracker.getStatus()
    expect(status).toMatchObject({ ok: false, online: 1, backoff: 1, servers: 2 })
    expect(status.lastError).toContain('remote-a')
    expect(status.serverList.find((server) => server.name === 'remote-a')).toMatchObject({
      state: 'backoff',
      consecutiveFailures: 1,
      nextRetryAt: T0 + 30_000,
      lastError: 'remote-a unreachable'
    })
    expect(status.serverList.find((server) => server.name === 'remote-b')).toMatchObject({
      state: 'online',
      consecutiveFailures: 0
    })
    expect(logs).toHaveLength(1)

    // Inside the backoff window remote-a is skipped, remote-b still polls.
    nowRef.value = T0 + 15_000
    await tracker.pollNow()
    expect(cli.calls.worktrees.filter((sel) => sel === 'remote-a')).toHaveLength(1)
    expect(cli.calls.worktrees.filter((sel) => sel === 'remote-b')).toHaveLength(2)
    expect(tracker.getEntries().map((item) => item.id)).toEqual(['remote:agent:remote-b:pane-b'])
    expect(logs).toHaveLength(1)

    // 30s -> 60s -> 120s cap escalation, logging stops at three failures.
    nowRef.value = T0 + 30_000
    await tracker.pollNow()
    expect(tracker.getStatus().serverList.find((server) => server.name === 'remote-a')).toMatchObject({
      state: 'backoff',
      consecutiveFailures: 2,
      nextRetryAt: T0 + 90_000
    })
    expect(logs).toHaveLength(2)
    nowRef.value = T0 + 90_000
    await tracker.pollNow()
    expect(tracker.getStatus().serverList.find((server) => server.name === 'remote-a')).toMatchObject({
      state: 'backoff',
      consecutiveFailures: 3,
      nextRetryAt: T0 + 210_000
    })
    expect(logs).toHaveLength(3)
    nowRef.value = T0 + 210_000
    await tracker.pollNow()
    expect(tracker.getStatus().serverList.find((server) => server.name === 'remote-a')).toMatchObject({
      state: 'backoff',
      consecutiveFailures: 4,
      nextRetryAt: T0 + 330_000
    })
    expect(logs).toHaveLength(3)

    // Recovery resets the server to online and restores its rows.
    remoteAOk = true
    nowRef.value = T0 + 330_000
    await tracker.pollNow()
    status = tracker.getStatus()
    expect(status).toMatchObject({ ok: true, online: 2, backoff: 0 })
    expect(status.serverList.find((server) => server.name === 'remote-a')).toMatchObject({
      state: 'online',
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastError: null
    })
    expect(tracker.getEntries().map((item) => item.id).sort()).toEqual([
      'remote:agent:remote-a:pane-a',
      'remote:agent:remote-b:pane-b'
    ])
    expect(logs).toHaveLength(3)
  })

  it('bounds remote poll concurrency across servers', async () => {
    const cli = makeCli()
    cli.environments = Array.from({ length: 6 }, (_, index) => env(`e${index}`, `remote-${index}`))
    const active = { current: 0, max: 0 }
    for (let index = 0; index < 6; index += 1) {
      cli.worktrees[`remote-${index}`] = async () => {
        active.current += 1
        active.max = Math.max(active.max, active.current)
        await new Promise((resolve) => setTimeout(resolve, 4))
        active.current -= 1
        return [worktree({ worktreeId: `wt-${index}`, agents: [agent({ paneKey: `pane-${index}` })] })]
      }
    }
    const { tracker } = makeTracker(cli, { maxConcurrency: 3 })
    await tracker.pollNow()
    expect(active.max).toBeLessThanOrEqual(3)
    expect(active.max).toBeGreaterThanOrEqual(1)
    expect(cli.calls.worktrees).toHaveLength(6)
    expect(tracker.getStatus().agents).toBe(6)
  })

  it('sanitizes discovery errors and reports them in status', async () => {
    const cli = makeCli()
    cli.environments = async () => {
      throw new Error('boom\u001b[31m\u0000\nsecond line')
    }
    const { tracker } = makeTracker(cli)
    await tracker.pollNow()
    const status = tracker.getStatus()
    expect(status.ok).toBe(false)
    expect(status.servers).toBe(0)
    expect(status.lastError).not.toContain('\u001b')
    expect(status.lastError).not.toContain('\u0000')
    expect(status.lastError).toContain('second line')
  })
})

describe('RemoteTracker unread completion and lifecycle', () => {
  it('marks completion unread once, notifies after the first poll and clears on markRead/markAllRead', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    let agentState = 'working'
    cli.worktrees = {
      'remote-a': () => [
        worktree({
          worktreeId: 'wt-1',
          lastActivityAt: T0,
          agents: [agent({ paneKey: 'pane-1', state: agentState })]
        })
      ]
    }
    const { tracker, notified, nowRef, changes } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'working', unread: false })
    expect(notified).toEqual([])

    // working -> done: unread + one notification.
    agentState = 'done'
    nowRef.value = T0 + 15_000
    await tracker.pollNow()
    let row = tracker.getEntries()[0]
    expect(row).toMatchObject({ state: 'done', unread: true })
    expect(notified).toHaveLength(1)
    expect(notified[0][0]).toMatchObject({ id: 'remote:agent:remote-a:pane-1', hostLabel: 'remote-a' })
    expect(changes).toContain('poll')

    // Repeating the same done state keeps unread but does not re-notify.
    nowRef.value = T0 + 30_000
    await tracker.pollNow()
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'done', unread: true })
    expect(notified).toHaveLength(1)

    // markRead clears it and it stays cleared across polls.
    expect(tracker.markRead('remote:agent:remote-a:pane-1')).toBe(true)
    expect(tracker.markRead('remote:agent:remote-a:pane-1')).toBe(false)
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'done', unread: false })
    nowRef.value = T0 + 45_000
    await tracker.pollNow()
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'done', unread: false })
    expect(notified).toHaveLength(1)

    // done -> failed is a new terminal transition: unread + notify.
    agentState = 'failed'
    nowRef.value = T0 + 60_000
    await tracker.pollNow()
    row = tracker.getEntries()[0]
    expect(row).toMatchObject({ state: 'failed', unread: true })
    expect(notified).toHaveLength(2)

    // markAllRead clears every unread row.
    expect(tracker.markAllRead()).toBe(true)
    expect(tracker.markAllRead()).toBe(false)
    expect(tracker.getEntries()[0].unread).toBe(false)
  })

  it('keeps the first poll quiet and marks source-unread completions unread without notifying', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    cli.worktrees = {
      'remote-a': [
        worktree({
          worktreeId: 'wt-u',
          unread: true,
          agents: [agent({ paneKey: 'pane-u', state: 'done' })]
        })
      ]
    }
    const { tracker, notified } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'done', unread: true })
    expect(notified).toEqual([])
  })

  it('treats a newly discovered recently active done agent as a completion after the first poll', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    let trees: OrcaRemoteWorktree[] = []
    cli.worktrees = { 'remote-a': () => trees }
    const { tracker, notified, nowRef } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getEntries()).toEqual([])

    trees = [
      worktree({
        worktreeId: 'wt-new',
        lastActivityAt: T0 + 15_000,
        agents: [agent({ paneKey: 'pane-new', state: 'done' })]
      })
    ]
    nowRef.value = T0 + 15_000
    await tracker.pollNow()
    expect(tracker.getEntries()[0]).toMatchObject({ state: 'done', unread: true })
    expect(notified).toHaveLength(1)
  })

  it('disables cleanly and resumes polling when re-enabled', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    cli.worktrees = { 'remote-a': [worktree({ agents: [agent({ state: 'working' })] })] }
    const { tracker, changes } = makeTracker(cli)
    await tracker.pollNow()
    expect(tracker.getStatus()).toMatchObject({ enabled: true, servers: 1, items: 1 })

    tracker.setEnabled(false)
    expect(tracker.getStatus()).toMatchObject({
      enabled: false,
      servers: 0,
      agents: 0,
      items: 0,
      lastPolledAt: null
    })
    expect(tracker.getEntries()).toEqual([])
    const callsBefore = cli.calls.worktrees.length
    await tracker.pollNow()
    expect(cli.calls.worktrees).toHaveLength(callsBefore)

    tracker.setEnabled(true)
    await tracker.pollNow()
    expect(tracker.getStatus()).toMatchObject({ enabled: true, servers: 1, items: 1 })
    expect(changes).toContain('disabled')
    expect(changes).toContain('enabled')
  })

  it('starts and stops its timer loop with the adaptive interval', async () => {
    const cli = makeCli()
    cli.environments = [env('env-a', 'remote-a')]
    cli.worktrees = { 'remote-a': [] }
    const timers: { callback: () => void; ms: number; cleared: boolean }[] = []
    const { tracker } = makeTracker(cli, {
      setTimer: (callback, ms) => {
        const entry = { callback, ms, cleared: false }
        timers.push(entry)
        return entry as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (timer) => {
        ;(timer as unknown as { cleared: boolean }).cleared = true
      }
    })
    tracker.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(15_000)
    tracker.setAdaptiveState({ islandVisible: false, orcaVisible: true, orcaFocused: true })
    expect(timers[0].cleared).toBe(true)
    expect(timers[1].ms).toBe(60_000)
    tracker.stop()
    expect(timers[1].cleared).toBe(true)
  })
})
