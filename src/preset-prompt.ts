// 选档提示词：注册 create_session 时先放通用文案，随后异步读宿主 agentPresets.list()，
// 把此刻可用的档（id / 名称 / 说明）拼成一段提示词回填进工具描述——
// 默认不传 preset、跟随 launch-options.json 的配置；默认不传时 AGY 守门在「配置为通过校验的具体档名（非 standard/default）且目标 provider 为 agy」时自动改 standard，配置为 auto 时守门不介入、目标为 agy 才需显式传 standard；显式非空档名压过配置并成为守门输入（先经宿主档名校验）；清单只供了解，插件不写任何「什么卡选什么档」的语义判断。

export type PresetEntry = {
  id: string
  name?: string
  description?: string
  broken?: unknown
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

// 宿主 list() 回的形状是 { id, name?, description?, order?, broken? }[]；这里只保留要展示的四项。
export function toPresetEntries(raw: unknown): PresetEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: PresetEntry[] = []
  for (const item of raw) {
    const record = item as { id?: unknown; name?: unknown; description?: unknown; broken?: unknown } | undefined
    const id = nonEmpty(record?.id)
    if (id === undefined) continue
    const entry: PresetEntry = { id }
    const pname = nonEmpty(record?.name)
    if (pname !== undefined) entry.name = pname
    const pdesc = nonEmpty(record?.description)
    if (pdesc !== undefined) entry.description = pdesc
    if (record?.broken !== undefined) entry.broken = record.broken
    entries.push(entry)
  }
  return entries
}

// broken 一律剔除出可选清单（坏档造出来的会话跑不起来），单独一句点出来，别让派单方选到。
export function formatPresetPrompt(entries: PresetEntry[]): string {
  const usable = entries.filter((entry) => entry.broken === undefined)
  const broken = entries.filter((entry) => entry.broken !== undefined)
  const lines: string[] = [
    '选档（preset）：默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置；不得无故手传覆盖（只有用户明确要求改档时才显式传）。默认不传时：配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`，不用手传（配置了无效或损坏的档名仍整单失败，不建会话）；配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，若宿主默认档非 `standard` 且目标会是 `agy` provider，才显式传 `standard`（或先把配置 `preset` 写成具体档名）。显式传非空档名会压过配置并成为守门输入：`default` 直接落 `standard`；其他档名先按宿主档名校验（不认或损坏整单失败，不会被守门兜底），通过校验且非 `standard` 的有效档名在 `agy` 目标上同样被改成 `standard`；显式 `auto` 按普通档名查表（通常 `preset-unknown`）；空串等同未传。下面是这个宿主此刻可用的 agent 预设，仅供了解：',
  ]
  if (usable.length === 0) {
    lines.push('- （宿主此刻没有报告任何可用的档）')
  } else {
    for (const entry of usable) {
      const label = entry.name === undefined ? entry.id : `${entry.id}（${entry.name}）`
      lines.push(entry.description === undefined ? `- ${label}` : `- ${label}：${entry.description}`)
    }
  }
  if (broken.length > 0) {
    lines.push(`以下档宿主已标记损坏、跑不起来，不要选：${broken.map((entry) => entry.id).join('、')}`)
  }
  lines.push('不传 `preset` ＝ 按 `launch-options.json` 的配置走（配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，读不到兜底 `standard`；配置为通过校验的非 `standard`/`default` 具体档名且目标 provider 为 `agy` 时守门自动改 `standard`）。')
  return lines.join('\n')
}

// 宿主没暴露/读不出清单时的通用文案：不含具体候选档名，只保留默认口径与 AGY 安全兜底。
export function fallbackPresetPrompt(reason?: string): string {
  const head = '选档（preset）：默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置；不得无故手传覆盖（只有用户明确要求改档时才显式传）。默认不传时：配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`（配置了无效或损坏的档名仍整单失败，不建会话）；配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，若宿主默认档非 `standard` 且目标会是 `agy` provider，才显式传 `standard`（或先把配置 `preset` 写成具体档名）。显式传非空档名会压过配置并成为守门输入：`default` 直接落 `standard`；其他档名先按宿主档名校验（不认或损坏整单失败，不会被守门兜底），通过校验且非 `standard` 的有效档名在 `agy` 目标上同样被改成 `standard`；显式 `auto` 按普通档名查表（通常 `preset-unknown`）；空串等同未传。这个宿主此刻没有给出可读的 agent 预设清单。'
  return reason === undefined ? head : `${head}（读取失败：${reason}）`
}

type ListableRegistry = { list?: () => unknown }

// 读宿主 agentPresets.list()；任何失败都落回通用文案，不抛。
export async function loadPresetPrompt(services: { agentPresets?: unknown }): Promise<{ prompt: string; source: 'host' | 'fallback' }> {
  const registry = services.agentPresets as ListableRegistry | undefined
  if (typeof registry?.list !== 'function') {
    return { prompt: fallbackPresetPrompt('宿主没有 agentPresets.list'), source: 'fallback' }
  }
  try {
    const raw = await registry.list()
    const entries = toPresetEntries(raw)
    if (entries.length === 0) {
      return { prompt: fallbackPresetPrompt('宿主返回的档清单为空或是认不出的形状'), source: 'fallback' }
    }
    return { prompt: formatPresetPrompt(entries), source: 'host' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { prompt: fallbackPresetPrompt(reason), source: 'fallback' }
  }
}