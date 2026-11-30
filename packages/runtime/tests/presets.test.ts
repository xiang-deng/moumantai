import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  allowList,
  CAPABILITY_ROWS,
  InvalidPresetIdError,
  presetIdFor,
  presetRows,
  removePreset,
  renderEntryList,
  UnknownCapabilityError,
  writePreset,
} from '../src/presets/index.ts'
import { APP_CAPABILITIES } from '@moumantai/app'

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-preset-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const COMPOSITION = 'agent.cordis.yml'

describe('capability map', () => {
  it('covers every capability the SDK defines, so an unknown one is a real refusal', async () => {
    expect(Object.keys(CAPABILITY_ROWS).sort()).toEqual([...APP_CAPABILITIES].sort())
    expect(() => presetRows(['telepathy'])).toThrow(UnknownCapabilityError)
    expect(() => allowList(['telepathy'])).toThrow(UnknownCapabilityError)
  })

  it('http yields the web-fetch rows behind an isolated group and the web_fetch allow entry', async () => {
    const rows = presetRows(['http'])
    expect(rows.map((r) => r.name)).toEqual(['cordis:group'])
    expect(rows[0]?.group).toBe(true)
    expect(rows[0]?.isolate).toEqual({ web: true })
    const children = rows[0]?.config as Array<{ id: string; name: string; config?: unknown }>
    expect(children.map((r) => r.name)).toEqual([
      '@deepseek-ai/dsh-web',
      '@deepseek-ai/dsh-web-fetch-http',
      '@deepseek-ai/dsh-tool-web',
    ])
    expect(children.find((r) => r.id === 'tool-web')?.config).toEqual({
      fetch: true,
      search: false,
    })
    expect(allowList(['http'])).toEqual(['web_fetch'])
  })

  it('a capability with no agent-world consequence contributes nothing', async () => {
    expect(presetRows(['assets', 'credentials', 'notifications', 'background'])).toEqual([])
    expect(allowList(['assets', 'background'])).toEqual([])
  })

  it('never names an own-layer tool: the allow list is globals only (P7)', async () => {
    // `restrict({ allow })` throws on a name the scope does not INHERIT, so app
    // tools and synthesized `view_*` names must never appear here.
    for (const cap of APP_CAPABILITIES) {
      for (const tool of allowList([cap])) expect(tool.startsWith('view_')).toBe(false)
    }
  })

  it('de-duplicates rows across capabilities', async () => {
    expect(presetRows(['http', 'http']).map((r) => r.id)).toEqual(['web-group'])
  })
})

describe('preset ids', () => {
  it('prefixes the app id and refuses anything that could escape the root', async () => {
    expect(presetIdFor('spend-tracker')).toBe('mmt-spend-tracker')
    expect(() => presetIdFor('../evil')).toThrow(InvalidPresetIdError)
    expect(() => presetIdFor('Has:Colon')).toThrow(InvalidPresetIdError)
  })
})

describe('renderEntryList', () => {
  it('emits the loader entry-list dialect, and an empty composition as []', async () => {
    expect(renderEntryList([])).toBe('[]\n')
    expect(renderEntryList(presetRows(['http']))).toBe(
      [
        "- id: 'web-group'",
        "  name: 'cordis:group'",
        '  group: true',
        '  isolate:',
        '    web: true',
        '  config:',
        "    - id: 'web'",
        "      name: '@deepseek-ai/dsh-web'",
        '      config:',
        "        fetchProvider: 'http'",
        "    - id: 'web-fetch-http'",
        "      name: '@deepseek-ai/dsh-web-fetch-http'",
        "    - id: 'tool-web'",
        "      name: '@deepseek-ai/dsh-tool-web'",
        '      config:',
        '        fetch: true',
        '        search: false',
        '',
      ].join('\n'),
    )
  })

  it('refuses a value it cannot render rather than emitting broken YAML', async () => {
    expect(() => renderEntryList([{ id: 'x', name: 'y', config: { nested: { a: 1 } } }])).toThrow(
      TypeError,
    )
  })
})

describe('writePreset', () => {
  it('writes the directory dsh-agent-presets discovers, with display metadata', async () => {
    const root = tempRoot()
    const result = await writePreset(root, 'spend-tracker', {
      displayName: 'Spend Tracker',
      description: 'Where the money went.',
      grants: ['http'],
    })
    expect(result.presetId).toBe('mmt-spend-tracker')
    expect(result.written).toBe(true)
    expect(fs.readFileSync(path.join(result.dir, COMPOSITION), 'utf8')).toContain(
      '@deepseek-ai/dsh-tool-web',
    )
    expect(fs.readFileSync(path.join(result.dir, 'preset.yml'), 'utf8')).toBe(
      "name: 'Spend Tracker'\ndescription: 'Where the money went.'\n",
    )
  })

  it('does NOT rewrite the composition on an artifact-only update (P1: rewrites leak a generation)', async () => {
    const root = tempRoot()
    const first = await writePreset(root, 'notes', {
      displayName: 'Notes',
      description: '',
      grants: ['http'],
    })
    const composition = path.join(first.dir, COMPOSITION)
    const stamp = fs.statSync(composition).mtimeMs
    const before = fs.readFileSync(composition, 'utf8')

    const second = await writePreset(
      root,
      'notes',
      { displayName: 'Notes v2', description: 'x', grants: ['http'] },
      ['http'],
    )
    expect(second.written).toBe(false)
    expect(fs.readFileSync(composition, 'utf8')).toBe(before)
    expect(fs.statSync(composition).mtimeMs).toBe(stamp)
    // Display text has no generation, so it is kept current.
    expect(fs.readFileSync(path.join(second.dir, 'preset.yml'), 'utf8')).toContain(
      "name: 'Notes v2'",
    )
  })

  it('rewrites when the capability set changes, in either direction', async () => {
    const root = tempRoot()
    const first = await writePreset(root, 'notes', {
      displayName: 'Notes',
      description: '',
      grants: [],
    })
    const composition = path.join(first.dir, COMPOSITION)
    expect(fs.readFileSync(composition, 'utf8')).toBe('[]\n')

    const grown = await writePreset(
      root,
      'notes',
      { displayName: 'Notes', description: '', grants: ['http'] },
      [],
    )
    expect(grown.written).toBe(true)
    // The row `http` grants, named in full: a rewrite that dropped the tool row
    // would still leave a file mentioning "web".
    expect(fs.readFileSync(composition, 'utf8')).toContain('@deepseek-ai/dsh-tool-web')

    const shrunk = await writePreset(
      root,
      'notes',
      { displayName: 'Notes', description: '', grants: [] },
      ['http'],
    )
    expect(shrunk.written).toBe(true)
    expect(fs.readFileSync(composition, 'utf8')).toBe('[]\n')
  })

  it('order does not count as a change', async () => {
    const root = tempRoot()
    await writePreset(root, 'notes', {
      displayName: 'N',
      description: '',
      grants: ['http', 'assets'],
    })
    const second = await writePreset(
      root,
      'notes',
      { displayName: 'N', description: '', grants: ['assets', 'http'] },
      ['http', 'assets'],
    )
    expect(second.written).toBe(false)
  })

  it('writes when the recorded set matches but the file is gone', async () => {
    const root = tempRoot()
    const first = await writePreset(root, 'notes', {
      displayName: 'N',
      description: '',
      grants: [],
    })
    fs.rmSync(path.join(first.dir, COMPOSITION))
    const again = await writePreset(
      root,
      'notes',
      { displayName: 'N', description: '', grants: [] },
      [],
    )
    expect(again.written).toBe(true)
  })
})

describe('removePreset', () => {
  it('removes the directory and reports whether one existed', async () => {
    const root = tempRoot()
    const { dir } = await writePreset(root, 'notes', {
      displayName: 'N',
      description: '',
      grants: [],
    })
    expect(removePreset(root, 'notes')).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
    expect(removePreset(root, 'notes')).toBe(false)
  })
})
