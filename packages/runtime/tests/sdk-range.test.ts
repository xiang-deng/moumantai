import { describe, expect, it } from 'vitest'
import { sdkRangeAdmits } from '../src/app/sdk-range.ts'

describe('sdkRangeAdmits', () => {
  it('admits the ranges an author is expected to write', () => {
    expect(sdkRangeAdmits('^0.1.0', '0.1.4')).toBe(true)
    expect(sdkRangeAdmits('^0.1.0', '0.2.0')).toBe(false)
    expect(sdkRangeAdmits('~1.2.0', '1.2.9')).toBe(true)
    expect(sdkRangeAdmits('>=0.1.0 <1.0.0', '0.9.9')).toBe(true)
    expect(sdkRangeAdmits('^1.0.0 || ^2.0.0', '2.3.0')).toBe(true)
    expect(sdkRangeAdmits('*', '9.9.9')).toBe(true)
  })

  it('treats an empty range as "no declaration"', () => {
    expect(sdkRangeAdmits('', '0.1.0')).toBe(true)
  })

  it('refuses a range it cannot parse instead of admitting every host', () => {
    expect(sdkRangeAdmits('garbage', '0.1.0')).toBe(false)
    expect(sdkRangeAdmits('^0.1', '0.1.0')).toBe(false)
    expect(sdkRangeAdmits('>= banana', '0.1.0')).toBe(false)
    // One good alternative still admits.
    expect(sdkRangeAdmits('garbage || ^0.1.0', '0.1.0')).toBe(true)
  })

  it('abstains when the installed version itself is unreadable', () => {
    expect(sdkRangeAdmits('^0.1.0', '')).toBe(true)
  })
})
