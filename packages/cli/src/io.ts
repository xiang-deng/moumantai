/**
 * The terminal, as an interface the commands take rather than reach for.
 *
 * Every command is `(io, args) => Promise<number>`, so a test drives it in-process
 * with a recording {@link Io} instead of spawning `node lib/bin.js` and parsing
 * stdout. That is also what makes `auth` testable: the authorization seam asks
 * questions through a callback, and the answers come from {@link Io.readLine},
 * which a test scripts.
 *
 * @module @moumantai/cli/io
 */
import { createInterface } from 'node:readline/promises'
import { stdin, stdout, stderr } from 'node:process'
import { Writable } from 'node:stream'

/** What a prompt needs to know beyond its text. */
export interface ReadLineOptions {
  /** The question to print before reading. */
  prompt?: string
  /** Do not echo what is typed (an API key). */
  secret?: boolean
  /**
   * Withdraws this read. The authorization seam aborts a prompt when its own
   * loopback callback wins the race (P14), so a read that ignores this would
   * block on stdin forever after the flow already moved on.
   */
  signal?: AbortSignal
}

/** The terminal a command writes to and reads from. */
export interface Io {
  /** Write one line to stdout. */
  out(text: string): void
  /** Write one line to stderr. */
  err(text: string): void
  /** The environment the command reads `DSH_HOME` and credentials from. */
  readonly env: Record<string, string | undefined>
  /** The invocation directory a relative path argument resolves against. */
  readonly cwd: string
  /**
   * Read one line from the terminal.
   * @param options - the question, whether to echo, and the withdrawal signal.
   * @returns the line, without its newline.
   * @throws {@link ReadAbortedError} when `signal` aborts first.
   */
  readLine(options?: ReadLineOptions): Promise<string>
}

/** A read that its own signal withdrew — never a decline, never a failure. */
export class ReadAbortedError extends Error {
  readonly code = 'READ_ABORTED'
  constructor() {
    super('the prompt was withdrawn before an answer was typed')
    this.name = 'ReadAbortedError'
  }
}

/**
 * The streams {@link stdioIo} talks to. Injectable for ONE reason: a secret
 * prompt's masking is invisible from the outside, which is how the previous
 * attempt stayed a no-op — it assigned `_writeToOutput`, a property
 * `node:readline/promises` does not have, and nothing could observe that the
 * key was still being echoed. A test now passes its own streams and asserts
 * the secret never reaches the terminal.
 */
export interface StdioStreams {
  input: NodeJS.ReadableStream & { isTTY?: boolean }
  output: NodeJS.WritableStream
  error: NodeJS.WritableStream
}

/** The real terminal. */
export function stdioIo(
  streams: StdioStreams = { input: stdin, output: stdout, error: stderr },
): Io {
  const { input, output, error: errorStream } = streams
  return {
    out: (text) => void output.write(`${text}\n`),
    err: (text) => void errorStream.write(`${text}\n`),
    env: process.env,
    cwd: process.cwd(),
    async readLine(options: ReadLineOptions = {}) {
      // readline has no masked read, and it has no echo hook we may use either:
      // `_writeToOutput` is not a property of a `node:readline/promises`
      // interface, so assigning it was a no-op and every pasted key was echoed
      // into the scrollback. The only seam we actually own is the output STREAM,
      // so a secret read hands readline a gate instead of stdout: the prompt is
      // written through, and from the moment the answer starts arriving only the
      // line break is. Everything typed is swallowed.
      const secret = options.secret === true
      let muted = false
      const gate = new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
          const text = typeof chunk === 'string' ? chunk : chunk.toString()
          if (!muted) output.write(chunk)
          else if (text.includes('\n')) output.write('\n')
          callback()
        },
      })
      const rl = createInterface({
        input,
        output: secret ? gate : output,
        terminal: input.isTTY === true,
      })
      try {
        // `question()` writes the prompt before it yields, so muting on the
        // next line hides the answer and nothing else.
        const pending = rl.question(options.prompt ?? '', { signal: options.signal })
        muted = secret
        return await pending
      } catch (error) {
        if (options.signal?.aborted === true) throw new ReadAbortedError()
        throw error
      } finally {
        rl.close()
      }
    },
  }
}

/** An {@link Io} that records what a command printed, for tests. */
export interface RecordingIo extends Io {
  /** Every stdout line, in order. */
  readonly stdout: string[]
  /** Every stderr line, in order. */
  readonly stderr: string[]
  /** stdout joined with newlines — what the user would have seen. */
  text(): string
}

/**
 * A recording terminal.
 *
 * @param options - the environment, cwd, and the answers `readLine` serves in order.
 * @returns the recording io.
 */
export function recordingIo(
  options: { env?: Record<string, string | undefined>; cwd?: string; answers?: string[] } = {},
): RecordingIo {
  const out: string[] = []
  const err: string[] = []
  const answers = [...(options.answers ?? [])]
  return {
    stdout: out,
    stderr: err,
    text: () => out.join('\n'),
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    env: options.env ?? {},
    cwd: options.cwd ?? process.cwd(),
    async readLine(readOptions: ReadLineOptions = {}) {
      if (readOptions.signal?.aborted === true) throw new ReadAbortedError()
      const answer = answers.shift()
      if (answer === undefined) throw new Error('recordingIo: no scripted answer left for readLine')
      return answer
    },
  }
}
