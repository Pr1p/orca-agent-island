import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  LANGUAGE_LABELS,
  MESSAGES,
  formatElapsedIn,
  formatRelativeTimeIn,
  languageLabel,
  languageOptions,
  normalizeLanguage,
  t
} from '../src/i18n'
import { UI_LANGUAGES } from '../src/types'

describe('offline i18n dictionary completeness', () => {
  const zhKeys = Object.keys(MESSAGES['zh-CN']).sort()

  it('defines the four supported languages with the exact endonym labels', () => {
    expect([...UI_LANGUAGES]).toEqual(['en', 'zh-CN', 'ko', 'ja'])
    expect(LANGUAGE_LABELS).toEqual({
      en: 'English',
      'zh-CN': '简体中文',
      ko: '한국어',
      ja: '日本語'
    })
    expect(languageOptions()).toEqual([
      { value: 'en', label: 'English' },
      { value: 'zh-CN', label: '简体中文' },
      { value: 'ko', label: '한국어' },
      { value: 'ja', label: '日本語' }
    ])
  })

  it('has no missing or extra keys in any language', () => {
    expect(zhKeys.length).toBeGreaterThan(100)
    for (const lang of UI_LANGUAGES) {
      const dict: Record<string, string> = MESSAGES[lang]
      const keys = Object.keys(dict).sort()
      expect(keys, `${lang} key set`).toEqual(zhKeys)
      for (const key of zhKeys) {
        const value = dict[key]
        expect(typeof value, `${lang}:${key}`).toBe('string')
        expect(value.trim().length, `${lang}:${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('interpolates placeholders consistently and safely', () => {
    expect(t('en', 'kpi.needsYouSub', { blocked: 2, waiting: 3 })).toBe('Blocked 2 · Waiting 3')
    expect(t('zh-CN', 'kpi.needsYouSub', { blocked: 2, waiting: 3 })).toBe('待确认 2 · 等待 3')
    expect(t('ko', 'item.messages', { count: 4 })).toBe('메시지 4개')
    expect(t('ja', 'item.messages', { count: 4 })).toBe('4 件のメッセージ')
    // Missing variables stay literal instead of printing "undefined".
    expect(t('en', 'kpi.needsYouSub', { blocked: 1 })).toBe('Blocked 1 · Waiting {waiting}')
    // Unknown keys fall back to the key itself instead of throwing.
    expect(t('en', 'definitely.missing' as never)).toBe('definitely.missing')
  })

  it('falls back to zh-CN for unknown or malformed language values', () => {
    for (const bad of ['fr', 'en-US', 'ZH-CN', '', null, undefined, 42, {}]) {
      expect(normalizeLanguage(bad), String(bad)).toBe('zh-CN')
      expect(languageLabel(bad), String(bad)).toBe('简体中文')
      expect(t(bad as never, 'topbar.refresh')).toBe('刷新状态')
    }
    for (const bad of ['fr', 'en-US', '', null]) {
      expect(formatElapsedIn(42_000, bad)).toBe('42 秒')
      expect(formatRelativeTimeIn(1_000, 2_000, '—', bad)).toBe('刚刚')
    }
  })

  it('stays fully offline and free of external links or network primitives', () => {
    const source = readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('http://')
    expect(source).not.toContain('https://')
    expect(source).not.toMatch(/\bfetch\s*\(/)
    expect(source).not.toMatch(/\bWebSocket\b/)
    expect(source).not.toMatch(/\bXMLHttpRequest\b/)
    expect(source).not.toContain('\r')
  })

  it('keeps the Chinese dictionary byte-compatible with the historical UI wording', () => {
    expect(t('zh-CN', 'topbar.refresh')).toBe('刷新状态')
    expect(t('zh-CN', 'items.empty')).toContain('岛上很安静')
    expect(t('zh-CN', 'notify.agentDoneTitle', { title: 'T' })).toBe('Agent 完工：T')
    expect(t('zh-CN', 'notify.botNeedsYouTitle', { bot: 'Orca Bot「reviewer」', number: ' #3' })).toBe(
      'Orca Bot「reviewer」需要你确认 #3'
    )
    expect(t('zh-CN', 'helper.degradedStrong')).toBe('降级模式说明：')
  })
})
