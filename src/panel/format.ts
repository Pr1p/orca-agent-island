// Pure presentation helpers for the control panel (also covered by tests).
// Every text helper accepts an optional UI language (defaults to zh-CN so the
// historical behaviour stays unchanged for callers that omit it).

import {
  DEFAULT_ISLAND_SCALE,
  type AgentState,
  type BotMonitorView,
  type DockEdge,
  type HelperPhase,
  type HelperPlatform,
  type IslandItemView,
  type UiLanguage,
  type VisibilityMode
} from '../types'
import {
  botHintIn,
  dockLabelIn,
  formatElapsedIn,
  formatRelativeTimeIn,
  phaseLabelIn,
  platformLabelIn,
  sourceLabelIn,
  stateLabelIn,
  targetLabelIn,
  visibilityLabelIn
} from '../i18n'

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Compact elapsed time: "42 秒", "3 分 12 秒", "2 小时 5 分", "3 天 4 小时". */
export function formatElapsed(ms: number, language: UiLanguage = 'zh-CN'): string {
  return formatElapsedIn(ms, language)
}

/** Token counts as compact text: 950, 1.2k, 12.3k, 1.25M. */
export function formatTokens(tokens: number | undefined | null): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return '—'
  const n = Math.round(tokens)
  if (n < 1000) return String(n)
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  const m = n / 1_000_000
  return `${m >= 100 ? Math.round(m) : m.toFixed(2).replace(/\.?0+$/, '')}M`
}

/** Relative time; `null`/invalid renders the fallback. */
export function formatRelativeTime(
  ts: number | null | undefined,
  now: number,
  fallback = '—',
  language: UiLanguage = 'zh-CN'
): string {
  return formatRelativeTimeIn(ts, now, fallback, language)
}

export const STATE_LABELS: Record<AgentState, string> = {
  working: '运行中',
  blocked: '待确认',
  waiting: '等待中',
  done: '完工',
  failed: '失败'
}

export function stateLabel(state: AgentState, language: UiLanguage = 'zh-CN'): string {
  const label = stateLabelIn(state, language)
  return label || state
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export function stateTone(state: AgentState): Tone {
  switch (state) {
    case 'working':
      return 'accent'
    case 'blocked':
      return 'warning'
    case 'waiting':
      return 'warning'
    case 'done':
      return 'success'
    case 'failed':
      return 'danger'
    default:
      return 'neutral'
  }
}

export const PHASE_LABELS: Record<HelperPhase, string> = {
  idle: '未下载',
  downloading: '下载中',
  verifying: '校验中',
  ready: '已就绪',
  starting: '启动中',
  running: '运行中',
  stopped: '已停止',
  error: '错误'
}

export function phaseLabel(phase: HelperPhase, language: UiLanguage = 'zh-CN'): string {
  const label = phaseLabelIn(phase, language)
  return label || phase
}

export function phaseTone(phase: HelperPhase): Tone {
  switch (phase) {
    case 'running':
      return 'success'
    case 'ready':
    case 'starting':
    case 'downloading':
    case 'verifying':
      return 'accent'
    case 'error':
      return 'danger'
    case 'stopped':
      return 'warning'
    case 'idle':
    default:
      return 'neutral'
  }
}

/** Converts the panel slider's integer percentage input (60..130) to the
 *  persisted 0.01-step scale. `114` -> `1.14`; invalid input keeps fallback. */
export function parseScaleInputValue(
  raw: string,
  fallback: number = DEFAULT_ISLAND_SCALE
): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) return fallback
  const pct = Math.max(60, Math.min(130, Math.round(numeric)))
  return Math.round(pct) / 100
}

export const VISIBILITY_LABELS: Record<VisibilityMode, string> = {
  'when-minimized': '仅 Orca 最小化时',
  'when-unfocused': 'Orca 失去焦点时',
  always: '始终显示'
}

export function visibilityLabel(
  mode: VisibilityMode,
  language: UiLanguage = 'zh-CN'
): string {
  return visibilityLabelIn(mode, language) || mode
}

export const DOCK_LABELS: Record<DockEdge, string> = {
  left: '左侧',
  right: '右侧',
  top: '顶部',
  bottom: '底部'
}

export function dockLabel(edge: DockEdge, language: UiLanguage = 'zh-CN'): string {
  return dockLabelIn(edge, language) || edge
}

export function platformLabel(
  platform: HelperPlatform | null,
  language: UiLanguage = 'zh-CN'
): string {
  return platformLabelIn(platform, language)
}

export function sourceLabel(
  source: 'none' | 'custom' | 'cache',
  language: UiLanguage = 'zh-CN'
): string {
  return sourceLabelIn(source, language)
}

export function targetLabel(
  item: Pick<IslandItemView, 'target'>,
  language: UiLanguage = 'zh-CN'
): string {
  return targetLabelIn(item, language)
}

/** Whether an item is a finished (done/failed) entry whose unread badge can be cleared. */
export function isUnreadFinished(item: Pick<IslandItemView, 'state' | 'unread'>): boolean {
  return item.unread && (item.state === 'done' || item.state === 'failed')
}

/** Bot monitor hint text. Every dynamic field (including `lastError` and
 *  relative timestamps) is HTML-escaped because the panel injects it into
 *  innerHTML. */
export function botHint(
  bot: BotMonitorView,
  now: number,
  language: UiLanguage = 'zh-CN'
): string {
  return botHintIn(bot, now, language)
}

/** Elapsed time right now: finished entries are fixed, other rows keep
 *  counting from the state's `generatedAt`. */
export function currentElapsed(
  item: Pick<IslandItemView, 'state' | 'elapsedMs'>,
  generatedAt: number,
  now: number
): number {
  if (item.state === 'done' || item.state === 'failed') return Math.max(0, item.elapsedMs)
  const drift = Number.isFinite(generatedAt) ? Math.max(0, now - generatedAt) : 0
  return Math.max(0, item.elapsedMs) + drift
}
