import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { detectDeviceAddresses } from '../src/network.ts'
import { deviceClassLabel } from '../src/host-api.ts'
import { DeviceClass } from '@moumantai/protocol/generated/moumantai/v1'
import * as skillPlugin from '../src/skill.ts'
import { initCompanionProfile, COMPANION_BUNDLES, DSH_WEB_BUNDLES } from '@moumantai/cli'

describe('@moumantai/dsh-companion', () => {
  it('detectDeviceAddresses always includes loopback and formats ws/http URLs', () => {
    const addrs = detectDeviceAddresses('127.0.0.1', 3000)
    expect(addrs.some((a) => a.address === '127.0.0.1' && a.wsUrl === 'ws://127.0.0.1:3000')).toBe(
      true,
    )
    const bound = detectDeviceAddresses('100.80.1.5', 3000)
    expect(bound[0]).toMatchObject({
      address: '100.80.1.5',
      kind: 'tailscale',
      wsUrl: 'ws://100.80.1.5:3000',
    })
  })

  it('registers the bundled build-moumantai-app skill on ctx.skills', async () => {
    const ctx = new Context()
    try {
      ctx.plugin(SkillRegistry)
      ctx.plugin(skillPlugin)
      await new Promise((r) => setTimeout(r, 20))
      const list = await ctx.skills.list()
      const found = list.find((s) => s.name === 'build-moumantai-app')
      expect(found).toBeDefined()
      expect(found?.invocation.modelInvocable).toBe(true)
      expect(found?.invocation.userInvocable).toBe(true)
      const full = await ctx.skills.get('build-moumantai-app')
      expect(full?.content).toContain('moumantai_link_app')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('initCompanionProfile composes dsh-base + dsh-web-app + companion bundles idempotently', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'mmt-comp-init-'))
    try {
      const dir = path.join(tmp, 'profiles', 'web')
      const first = initCompanionProfile(dir, { link: false })
      expect(first.created).toBe(true)
      expect(first.wroteModuleType).toBe(true)
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        type: string
        dsh: { profile: { bundles: string[] } }
      }
      expect(manifest.type).toBe('module')
      expect(manifest.dsh.profile.bundles).toEqual([...DSH_WEB_BUNDLES, ...COMPANION_BUNDLES])

      const second = initCompanionProfile(dir, { link: false })
      expect(second.created).toBe(false)
      expect(second.addedBundles).toEqual([])
      expect(second.wroteModuleType).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('deviceClassLabel maps all protocol DeviceClass enum variants accurately', () => {
    expect(deviceClassLabel(DeviceClass.PHONE)).toBe('phone')
    expect(deviceClassLabel(DeviceClass.WATCH)).toBe('watch')
    expect(deviceClassLabel(DeviceClass.GLASS)).toBe('glass')
    expect(deviceClassLabel(DeviceClass.IOT_SMALL)).toBe('iot')
    expect(deviceClassLabel(DeviceClass.HMI_PANEL)).toBe('hmi-panel')
    expect(deviceClassLabel(undefined)).toBeUndefined()
  })
})
