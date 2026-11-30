/**
 * What a secret prompt lets reach the terminal.
 *
 * `moumantai app setup <id>` reads API keys through `readLine({ secret: true })`,
 * and the masking used to be a no-op: it assigned `_writeToOutput`, which a
 * `node:readline/promises` interface does not have, so every pasted key was
 * echoed into the scrollback. Nothing could observe that, which is exactly why
 * it survived — the mechanism was untestable by construction.
 *
 * `stdioIo` now takes its streams, so these tests watch the real echo path
 * rather than a stand-in. `terminal: true` matters: readline only echoes for a
 * TTY, so a non-TTY test would pass against the broken code too.
 */
import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { stdioIo, type StdioStreams } from '../src/io.ts'

const SECRET = 'sk-test-not-a-real-key-0123456789'

/** A fake TTY pair, plus everything written to the "terminal". */
function fakeTerminal(): {
  streams: StdioStreams
  written: () => string
  type: (s: string) => void
} {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: () => void }
  input.isTTY = true
  // readline puts a TTY into raw mode; a PassThrough has no such method.
  input.setRawMode = () => {}
  const output = new PassThrough()
  let seen = ''
  output.on('data', (chunk: Buffer) => (seen += chunk.toString()))
  return {
    streams: { input, output, error: new PassThrough() },
    written: () => seen,
    type: (s) => void input.write(s),
  }
}

describe('secret prompts', () => {
  it('never echoes the answer, and still returns it', async () => {
    const term = fakeTerminal()
    const io = stdioIo(term.streams)

    const pending = io.readLine({ prompt: 'API key: ', secret: true })
    term.type(`${SECRET}\n`)

    expect(await pending).toBe(SECRET)
    expect(term.written()).not.toContain(SECRET)
  })

  it('still shows the prompt, so the user knows what is being asked', async () => {
    const term = fakeTerminal()
    const io = stdioIo(term.streams)

    const pending = io.readLine({ prompt: 'API key: ', secret: true })
    term.type(`${SECRET}\n`)
    await pending

    expect(term.written()).toContain('API key:')
  })

  it('leaves an ordinary prompt echoing as before', async () => {
    const term = fakeTerminal()
    const io = stdioIo(term.streams)

    const pending = io.readLine({ prompt: 'app id: ', secret: false })
    term.type('spend-tracker\n')

    expect(await pending).toBe('spend-tracker')
    // The old behaviour has to keep holding: a non-secret read is a normal
    // readline, echo and all.
    expect(term.written()).toContain('spend-tracker')
  })
})
