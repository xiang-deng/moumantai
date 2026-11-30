import { describe, expect, it } from 'vitest'
import { createKeyedFifo } from '../../src/app/keyed-fifo.ts'

describe('createKeyedFifo', () => {
  it('runs one key in order, past a rejection, without holding up another key', async () => {
    const fifo = createKeyedFifo()
    const log: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))

    const first = fifo.run('a', async () => {
      await gate
      log.push('a1')
      throw new Error('a1 failed')
    })
    const second = fifo.run('a', async () => {
      log.push('a2')
      return 'a2'
    })
    const other = fifo.run('b', async () => {
      log.push('b1')
      return 'b1'
    })

    expect(await other).toBe('b1')
    expect(log).toEqual(['b1'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect([...fifo.keys()]).toEqual(['a'])
    expect(fifo.has('a')).toBe(true)

    release()
    await expect(first).rejects.toThrow('a1 failed')
    expect(await second).toBe('a2')
    expect(log).toEqual(['b1', 'a1', 'a2'])
    // Drained queues are forgotten.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fifo.has('a')).toBe(false)
    expect([...fifo.keys()]).toEqual([])
  })
})
