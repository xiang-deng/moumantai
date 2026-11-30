/**
 * `parseScope` — the one place a wire string becomes a scope.
 *
 * Lives here rather than beside `shared/protocol/src/scope.ts` because the root
 * vitest config collects `packages/**` only, and this is the package that
 * applies the parser at the boundary. The rule it enforces: a composite
 * identifier gets one constructor and one parser, and the parser runs before
 * the value is compared against anything or used as a persistence key.
 *
 * What went wrong without it: `'spend-tracker'` (no `app:`) was taken verbatim,
 * so `appIdToScope(appId) !== conn.viewScope` never matched again and the
 * device stopped receiving its own fan-out, while the same raw string became an
 * agent-session key and minted a second session for an app that already had one.
 */
import { describe, expect, it } from 'vitest'
import {
  appIdToScope,
  audioChunkHeader,
  editScope,
  encodeAudioFrame,
  isScope,
  parseScope,
  scopeToAppId,
  scopeToDraftId,
} from '@moumantai/protocol'
import { AudioFormat } from '@moumantai/protocol/generated/moumantai/v1'
import { readAudioFrame } from '../src/wire.ts'

const DRAFT_ID = '0f8c2d4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5'

describe('parseScope', () => {
  it('accepts the two canonical shapes', () => {
    expect(parseScope('home')).toBe('home')
    expect(parseScope('app:spend-tracker')).toBe('app:spend-tracker')
    expect(parseScope('app:todo')).toBe('app:todo')
    expect(parseScope('app:a1')).toBe('app:a1')
  })

  it('refuses a bare app id rather than repairing it', () => {
    // The tempting "helpful" coercion. It hides the client bug until it
    // surfaces as a device that silently stopped updating.
    expect(parseScope('spend-tracker')).toBeNull()
    expect(parseScope('todo')).toBeNull()
  })

  it('refuses a malformed or hostile app id', () => {
    expect(parseScope('app:')).toBeNull()
    expect(parseScope('app:Spend-Tracker')).toBeNull()
    expect(parseScope('app:foo--bar')).toBeNull()
    expect(parseScope('app:-foo')).toBeNull()
    expect(parseScope('app:foo-')).toBeNull()
    expect(parseScope('app:../../etc')).toBeNull()
    expect(parseScope('app:a b')).toBeNull()
    expect(parseScope('')).toBeNull()
    expect(parseScope('Home')).toBeNull()
    expect(parseScope('app:app:todo')).toBeNull()
  })

  it('round-trips with the constructor it is the inverse of', () => {
    for (const appId of ['home', 'todo', 'spend-tracker', 'diet-tracker']) {
      const scope = appIdToScope(appId)
      expect(parseScope(scope)).toBe(scope)
      expect(scopeToAppId(scope) ?? 'home').toBe(appId)
    }
  })

  it('isScope agrees with parseScope', () => {
    expect(isScope('app:todo')).toBe(true)
    expect(isScope('todo')).toBe(false)
    expect(isScope(editScope(DRAFT_ID))).toBe(true)
  })

  it("accepts a draft's edit scope and round-trips it", () => {
    const scope = editScope(DRAFT_ID)
    expect(scope).toBe(`edit:${DRAFT_ID}`)
    expect(parseScope(scope)).toBe(scope)
    expect(scopeToDraftId(scope)).toBe(DRAFT_ID)
    // An edit scope names no app, and an app scope names no draft.
    expect(scopeToAppId(scope)).toBeNull()
    expect(scopeToDraftId('app:todo')).toBeNull()
    expect(scopeToDraftId('home')).toBeNull()
  })

  it('refuses an edit scope whose draft id is not a lowercase uuid', () => {
    expect(parseScope('edit:')).toBeNull()
    expect(parseScope(`edit:${DRAFT_ID.toUpperCase()}`)).toBeNull()
    expect(parseScope(`edit:${DRAFT_ID}x`)).toBeNull()
    expect(parseScope('edit:todo')).toBeNull()
    expect(parseScope(`edit:../${DRAFT_ID}`)).toBeNull()
    expect(parseScope(`edit:edit:${DRAFT_ID}`)).toBeNull()
    // The draft's preview instance key is not a scope either.
    expect(parseScope(`app:draft.${DRAFT_ID}`)).toBeNull()
  })
})

describe('readAudioFrame', () => {
  function frame(scope: string): Uint8Array {
    const header = audioChunkHeader({
      scope,
      format: AudioFormat.PCM16,
      sampleRate: 16_000,
      final: true,
    })
    return encodeAudioFrame(header, new Uint8Array(320))
  }

  it('reads a chunk on a scope a device can speak into', () => {
    expect(readAudioFrame(frame('home'))?.scope).toBe('home')
    expect(readAudioFrame(frame('app:todo'))?.scope).toBe('app:todo')
  })

  it('drops a chunk aimed at an edit scope: a dev conversation takes typed input only', () => {
    expect(readAudioFrame(frame(editScope(DRAFT_ID)))).toBeNull()
  })
})
