/**
 * The admin API's HTTP shape: JSON in, JSON out, one error envelope.
 *
 * Every failure is `{ error: { code, message } }` with an UPPER_SNAKE code, and
 * a typed runtime error's own `code` passes straight through. That is what lets
 * the CLI branch on `DEVICE_CODE_AMBIGUOUS` without matching on prose — the
 * whole reason the planes throw typed errors in the first place.
 *
 * @module @moumantai/device-server/admin/http
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** How many bytes an admin request body may carry. */
export const MAX_BODY_BYTES = 1024 * 1024

/** An HTTP status plus a stable code, thrown by a route handler. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/** Write one JSON response. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload ?? {})
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Write one error envelope. */
export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(res, status, { error: { code, message } })
}

/**
 * Map any thrown value onto a response.
 *
 * A `MoumantaiRuntimeError` (or anything else carrying an UPPER_SNAKE `code`)
 * keeps its code and answers 400 unless it is one of the two shapes with an
 * obvious status. Everything else is a 500 with `INTERNAL`, because a message
 * we did not design is not a contract.
 */
export function sendThrown(res: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendError(res, error.status, error.code, error.message)
    return
  }
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) {
    const status =
      code === 'APP_NOT_INSTALLED' || code === 'DEVICE_UNKNOWN'
        ? 404
        : code === 'DEVICE_CODE_AMBIGUOUS'
          ? 409
          : 400
    sendError(res, status, code, stripCode(error, code))
    return
  }
  sendError(res, 500, 'INTERNAL', error instanceof Error ? error.message : String(error))
}

/**
 * The message of a typed error, without the code it already prefixes itself
 * with.
 *
 * `MoumantaiRuntimeError` subclasses put the code in the message
 * (`DEVICE_UNKNOWN: no device matching "AB1"`) so a bare `throw` still reads
 * well in a log. The envelope carries `code` in its own field and every client
 * prints `${code}: ${message}`, so passing the message through verbatim
 * produced `DEVICE_UNKNOWN: DEVICE_UNKNOWN: no device matching "AB1"`. Strip it
 * here, once, rather than in each of the CLI's printers.
 *
 * @param error - the thrown value.
 * @param code - the code already extracted from it.
 * @returns the message with a leading `<code>: ` removed.
 */
function stripCode(error: unknown, code: string): string {
  const message = error instanceof Error ? error.message : String(error)
  const prefix = `${code}: `
  return message.startsWith(prefix) ? message.slice(prefix.length) : message
}

/**
 * Read and parse a JSON request body.
 *
 * An empty body is `{}` — every write route on this API has an optional body,
 * and forcing `Content-Length: 2` on a `POST …/approve` would be gratuitous.
 *
 * @param req - the request.
 * @returns the parsed object.
 * @throws {HttpError} 413 when the body is too large, 400 when it is not JSON.
 */
export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.byteLength
    if (size > MAX_BODY_BYTES)
      throw new HttpError(413, 'BODY_TOO_LARGE', 'request body exceeds 1 MiB')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'BAD_REQUEST', 'request body must be a JSON object')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'BAD_REQUEST', 'request body is not valid JSON')
  }
}

/** A string field from a request body. */
export function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string')
    throw new HttpError(400, 'BAD_REQUEST', `"${key}" must be a string`)
  return value
}

/** A required string field from a request body. */
export function requireString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body, key)
  if (value === undefined || value === '')
    throw new HttpError(400, 'BAD_REQUEST', `"${key}" is required`)
  return value
}

/** A number field from a request body. */
export function optionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) throw new HttpError(400, 'BAD_REQUEST', `"${key}" must be a number`)
  return num
}

/** A boolean field from a request body. */
export function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean')
    throw new HttpError(400, 'BAD_REQUEST', `"${key}" must be a boolean`)
  return value
}
