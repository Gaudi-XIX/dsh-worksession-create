// preset-prompt：选档提示词的纯逻辑（格式化清单 / 读宿主 list 的失败回退）。
import { describe, expect, test } from 'bun:test'
import { fallbackPresetPrompt, formatPresetPrompt, loadPresetPrompt, toPresetEntries } from '../src/preset-prompt'

describe('formatPresetPrompt', () => {
  test('列出每个可用档的 id、名称、说明，并写明默认跟随配置与 AGY 守门条件', () => {
    const text = formatPresetPrompt([
      { id: 'standard', name: '标准档', description: '日常够用' },
      { id: 'cordis', name: '创造模式', description: '改 DSH 本身' },
      { id: 'minimal' },
    ])
    expect(text).toContain('standard（标准档）：日常够用')
    expect(text).toContain('cordis（创造模式）：改 DSH 本身')
    expect(text).toContain('- minimal')
    expect(text).toContain('默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置')
    expect(text).toContain('配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`')
    expect(text).toContain('配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，若宿主默认档非 `standard` 且目标会是 `agy` provider，才显式传 `standard`')
    expect(text).toContain('显式传非空档名会压过配置并成为守门输入')
    expect(text).toContain('`default` 直接落 `standard`')
    expect(text).toContain('显式 `auto` 按普通档名查表（通常 `preset-unknown`）')
    expect(text).toContain('不传 `preset` ＝ 按 `launch-options.json` 的配置走（配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，读不到兜底 `standard`；配置为通过校验的非 `standard`/`default` 具体档名且目标 provider 为 `agy` 时守门自动改 `standard`）。')
    expect(text).not.toContain('由派单方自己判断')
    expect(text).not.toContain('显式传给 `preset`')
    expect(text).not.toContain('挑最贴合')
    expect(text).not.toContain('（或传 `auto`）')
  })

  test('剔除损坏档并单独点名，不让派单方选到跑不起来的档', () => {
    const text = formatPresetPrompt([
      { id: 'standard' },
      { id: 'broken-one', broken: 'missing plugin' },
    ])
    expect(text).toContain('- standard')
    expect(text).not.toContain('- broken-one')
    expect(text).toContain('不要选：broken-one')
  })

  test('清单为空时给出可读提示，而不是空段', () => {
    expect(formatPresetPrompt([])).toContain('（宿主此刻没有报告任何可用的档）')
  })
})

describe('toPresetEntries', () => {
  test('只保留有 id 的项，空串字段丢弃', () => {
    const entries = toPresetEntries([
      { id: 'a', name: '', description: '  ' },
      { name: 'no-id' },
      null,
      { id: ' b ', name: 'B' },
    ])
    expect(entries).toEqual([{ id: 'a' }, { id: 'b', name: 'B' }])
  })

  test('非数组一律空', () => {
    expect(toPresetEntries(undefined)).toEqual([])
    expect(toPresetEntries('x')).toEqual([])
  })
})

describe('loadPresetPrompt', () => {
  test('宿主有 list 且回非空清单 → source=host，提示词含档名', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { return [{ id: 'standard', name: '标准' }, { id: 'cordis' }] } } })
    expect(out.source).toBe('host')
    expect(out.prompt).toContain('standard（标准）')
    expect(out.prompt).toContain('cordis')
  })

  test('宿主没有 list → 回退通用文案（不含具体候选清单，只保留默认口径与 AGY 安全兜底）', async () => {
    const out = await loadPresetPrompt({})
    expect(out.source).toBe('fallback')
    expect(out.prompt).toContain('默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置')
    expect(out.prompt).toContain('配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`')
    expect(out.prompt).not.toContain('由派单方自己判断')
    expect(out.prompt).not.toContain('cordis')
    expect(out.prompt).not.toContain('- standard')
  })

  test('list 抛错 → 回退并在括号里带原因', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { throw new Error('boom') } } })
    expect(out.source).toBe('fallback')
    expect(out.prompt).toContain('boom')
  })

  test('list 回空数组 → 回退', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { return [] } } })
    expect(out.source).toBe('fallback')
  })
})

describe('fallbackPresetPrompt', () => {
  test('无原因时是纯通用文案；有原因时附在括号里', () => {
    expect(fallbackPresetPrompt()).not.toContain('读取失败')
    expect(fallbackPresetPrompt('读不到')).toContain('读取失败：读不到')
  })
})