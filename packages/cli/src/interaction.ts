/**
 * The terminal as an `AuthorizationInteraction`.
 *
 * The authorization seam owns the protocol; the surface that started an attempt
 * owns the conversation. This is that surface for a CLI: notices print, prompts
 * read a line, and a `select` answers with the chosen option's id.
 *
 * The one non-obvious rule comes from P14: a prompt carries its **own** signal,
 * which the flow aborts when it stops needing the answer — pi-ai's Anthropic
 * OAuth races a typed code against a loopback callback on `127.0.0.1:53692`, and
 * withdraws the paste prompt the moment the browser lands on the same machine.
 * A CLI that blocked on `readline` would hang forever after the login already
 * succeeded. So every read is raced against `prompt.signal`, and a withdrawn
 * read rejects with something that is NOT `AuthorizationDeclinedError`, because
 * only a human's "no" may say declined.
 *
 * @module @moumantai/cli/interaction
 */
import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization'
import type { AuthorizationInteraction, AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import type { Io } from './io.ts'

/** What the interaction saw, so a test can assert the conversation. */
export interface InteractionLog {
  /** Notices, in order. */
  notices: Array<{ message: string; url?: string; code?: string }>
  /** Prompts, in order, as `[kind, message]`. */
  prompts: Array<[string, string]>
}

/**
 * A terminal interaction over one {@link Io}.
 *
 * @param io - the terminal to print to and read from.
 * @returns the interaction and the log of what it saw.
 */
export function terminalInteraction(io: Io): {
  interaction: AuthorizationInteraction
  log: InteractionLog
} {
  const log: InteractionLog = { notices: [], prompts: [] }

  const interaction: AuthorizationInteraction = {
    notify(notice) {
      log.notices.push({
        message: notice.message,
        ...(notice.url === undefined ? {} : { url: notice.url }),
        ...(notice.code === undefined ? {} : { code: notice.code }),
      })
      io.out(notice.message)
      if (notice.url !== undefined) io.out(`  open: ${notice.url}`)
      if (notice.code !== undefined) io.out(`  code: ${notice.code}`)
    },

    async prompt(prompt: AuthorizationPrompt) {
      log.prompts.push([prompt.kind, prompt.message])
      if (prompt.kind === 'select') {
        io.out(prompt.message)
        prompt.options.forEach((option, index) => {
          const detail = option.description === undefined ? '' : ` — ${option.description}`
          io.out(`  ${String(index + 1)}) ${option.label} [${option.id}]${detail}`)
        })
        const answer = (
          await io.readLine({ prompt: '> ', ...(prompt.signal ? { signal: prompt.signal } : {}) })
        ).trim()
        if (answer === '') throw new AuthorizationDeclinedError('no option chosen')
        const byIndex = Number(answer)
        const chosen = Number.isInteger(byIndex)
          ? prompt.options[byIndex - 1]
          : prompt.options.find((option) => option.id === answer)
        if (!chosen)
          throw new AuthorizationDeclinedError(`"${answer}" is not one of the offered options`)
        return chosen.id
      }

      const placeholder = prompt.placeholder === undefined ? '' : ` (${prompt.placeholder})`
      io.out(`${prompt.message}${placeholder}`)
      const answer = await io.readLine({
        prompt: '> ',
        secret: prompt.kind === 'secret',
        ...(prompt.signal ? { signal: prompt.signal } : {}),
      })
      const trimmed = answer.trim()
      // An empty line is the only way a terminal user says "I am not doing this".
      if (trimmed === '') throw new AuthorizationDeclinedError('nothing was entered')
      return trimmed
    },
  }

  return { interaction, log }
}
