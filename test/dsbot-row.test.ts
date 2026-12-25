// 独立可开关的 DSBot 身份行：patch 行声明、包导出、构建产物与核心解耦四处一起验。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKSESSION_IDENTITY_SERVICE } from '../src/core'
import { WORKSESSION_IDENTITY_SERVICE as DSBOT_SERVICE } from '../src/dsbot'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

describe('同包独立 DSBot 身份行', () => {
  test('服务名常量与核心逐字一致', () => {
    expect(DSBOT_SERVICE).toBe(WORKSESSION_IDENTITY_SERVICE)
    expect(DSBOT_SERVICE).toBe('worksession-identity')
  })

  test('cordis.patch.yml 声明两行，身份行有独立 id 与子路径名', () => {
    const patch = read('cordis.patch.yml')
    const rows = [...patch.matchAll(/^\s+-\s+id:\s*(\S+)\s*\n\s+name:\s*(\S+)/gm)].map(m => [m[1], m[2]])
    expect(rows).toEqual([
      ['worksession-create', 'dsh-worksession-create'],
      ['dsbot-identity', 'dsh-worksession-create/dsbot'],
    ])
  })

  test('package.json 导出 ./dsbot 并把产物列进 files', () => {
    const pkg = JSON.parse(read('package.json')) as {
      exports: Record<string, string>
      files: string[]
    }
    expect(pkg.exports['./dsbot']).toBe('./dist/dsbot.js')
    expect(pkg.exports['./dsbot/locale/*']).toBe('./locale/dsbot/*')
    expect(pkg.files).toContain('dist/dsbot.js')
    expect(pkg.files).toContain('locale')
  })

  test('两行各有独立 locale 简介；DSBot 行不复用核心简介', () => {
    const coreZh = JSON.parse(read('locale/zh.json')) as { meta: { title: string; description: string } }
    const dsbotZh = JSON.parse(read('locale/dsbot/zh.json')) as { meta: { title: string; description: string } }
    const dsbotEn = JSON.parse(read('locale/dsbot/en.json')) as { meta: { title: string; description: string } }
    expect(coreZh.meta.title).toBe('dsh-worksession-create')
    expect(coreZh.meta.description).not.toContain('DSBot')
    expect(dsbotZh.meta.title).toContain('DSBot')
    expect(dsbotZh.meta.description).toContain('仅 DSBot 在场时')
    expect(dsbotEn.meta.title).toBe('DSBot identity')
  })

  test('核心 apply 不自动挂载身份服务，由独立行负责', () => {
    const coreEntry = read('src/index.ts')
    expect(coreEntry).not.toContain('installDsbotIdentity')
    expect(coreEntry).toContain('dsh-worksession-create/dsbot')
    const builtCore = read('index.js')
    expect(builtCore).not.toContain('installDsbotIdentity')
  })

  test('dist/dsbot.js 独立构建：外部 cordis、不内联核心、apply 调 installDsbotIdentity', () => {
    const out = read('dist/dsbot.js')
    expect(out).toContain('from "@deepseek-ai/cordis"')
    expect(out).toContain('installDsbotIdentity')
    expect(out).toContain('function apply(ctx)')
    expect(out).toContain('export {')
    expect(out).not.toContain('CREATE_DESCRIPTION_BASE')
    expect(out).not.toContain('defineTool')
  })
})
