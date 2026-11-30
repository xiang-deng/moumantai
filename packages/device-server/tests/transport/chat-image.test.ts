/**
 * T7.8 — the host half of chat attachments: an image `ChatInput` reaches the
 * model as an `ImageBlock`, or the socket refuses loudly — naming the input it
 * refused — before any turn, lease, or rate-limit budget is spent.
 *
 * `@moumantai/dsh-attachment-local` decodes every submitted raster through
 * `sharp` before admitting it, so these cases post a real (if tiny) PNG
 * rather than arbitrary bytes, except where admission itself is the subject.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ProtocolErrorCode } from '@moumantai/protocol/generated/moumantai/v1'
import { bootTestHost, waitFor, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'
import { connect, errorsOf, hello, ofCase, rgbPng } from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

const ONE_PX_PNG = rgbPng(1, 1)

/** One decoded content-block type from the last request the mock model saw. */
function lastRequestBlockTypes(h: TestHost): string[] {
  const request = h.ctx.mmtTestLlm.lastRequest()
  if (request === undefined) return []
  return request.messages.flatMap((m) => m.content).map((b) => b.type)
}

describe('chat image attachments (T7.8)', () => {
  it('an image chat input reaches the agent as an ImageBlock alongside the text', async () => {
    host = await bootTestHost({ reply: 'nice photo' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'what is this?',
          imageData: ONE_PX_PNG,
          imageMimeType: 'image/png',
        },
      },
    })

    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > 0, 20_000)
    const request = host.ctx.mmtTestLlm.lastRequest()!
    const blocks = request.messages.flatMap((m) => m.content)
    expect(blocks.some((b) => b.type === 'text' && b.text === 'what is this?')).toBe(true)
    const imageBlock = blocks.find((b) => b.type === 'image')
    expect(imageBlock).toBeDefined()
    if (imageBlock?.type !== 'image') throw new Error('wrong block type')
    expect(imageBlock.attachment.mediaType).toBe('image/png')
    // No refusal reached the client for a well-formed image turn.
    expect(client.received.filter(ofCase('error'))).toHaveLength(0)
    client.close()
  }, 120_000)

  it('a caption-less image is a valid turn (regression: the widened empty-text guard)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: 'home', text: '', imageData: ONE_PX_PNG, imageMimeType: 'image/png' },
      },
    })

    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > 0, 20_000)
    // Empty text means no text block at all: the content array carries only
    // the image, exactly as `onChatInput` builds it.
    expect(lastRequestBlockTypes(host)).toContain('image')
    expect(client.received.filter(ofCase('error'))).toHaveLength(0)
    client.close()
  }, 120_000)

  it('a text-only model refuses an image loudly and spends no turn', async () => {
    host = await bootTestHost({
      patch: [
        {
          id: 'mmt-test-llm',
          config: { provider: 'mock', reply: 'must not be used', inputModalities: ['text'] },
        },
      ],
    })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'look at this',
          clientMsgId: 'msg-text-only',
          imageData: ONE_PX_PNG,
          imageMimeType: 'image/png',
        },
      },
    })

    const error = await client.wait(ofCase('error'), 'text-only-model refusal')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/does not accept images/)
    expect(error.msg.payload.value.clientMsgId).toBe('msg-text-only')
    // The declared-text-only route never saw a request: the refusal landed
    // before the turn (and its budget) was ever spent.
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)
    client.close()
  }, 120_000)

  it('an unsupported image media type refuses loudly and spends no turn', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'look at this',
          clientMsgId: 'msg-bmp',
          imageData: ONE_PX_PNG,
          imageMimeType: 'image/bmp',
        },
      },
    })

    const error = await client.wait(ofCase('error'), 'unsupported-media-type refusal')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/unsupported image type/)
    expect(error.msg.payload.value.clientMsgId).toBe('msg-bmp')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)
    client.close()
  }, 120_000)

  it('the media types are the attachment store’s, not a list of the shell’s own', async () => {
    host = await bootTestHost({ reply: 'ok' })
    // A deployment whose store takes PNG only: a JPEG is refused at the door.
    const store = host.ctx.attachments!
    Object.defineProperty(store, 'imageLimits', {
      value: { ...store.imageLimits, mediaTypes: ['image/png'] },
    })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'look at this',
          clientMsgId: 'msg-jpeg',
          imageData: ONE_PX_PNG,
          imageMimeType: 'image/jpeg',
        },
      },
    })

    const error = await client.wait(ofCase('error'), 'not-accepted refusal')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toBe('unsupported image type: image/jpeg')
    expect(error.msg.payload.value.clientMsgId).toBe('msg-jpeg')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)
    client.close()
  }, 120_000)

  it('a genuinely empty message (no text, no image) is still refused', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: 'home', text: '   ', clientMsgId: 'msg-empty' },
      },
    })

    const error = await client.wait(ofCase('error'), 'empty-message refusal')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/empty/)
    expect(error.msg.payload.value.clientMsgId).toBe('msg-empty')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)
    client.close()
  }, 120_000)

  it('an image the store refuses is refused by name and spends no turn (5E)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // Six "PNGs" that are not images: past the five-turn budget, so a store
    // admission that ran AFTER the charge would rate-limit the sixth — and the
    // real turn behind them.
    const ids = ['bad-1', 'bad-2', 'bad-3', 'bad-4', 'bad-5', 'bad-6']
    for (const clientMsgId of ids) {
      client.send({
        payload: {
          case: 'chatInput',
          value: {
            scope: 'home',
            text: 'look',
            clientMsgId,
            imageData: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
            imageMimeType: 'image/png',
          },
        },
      })
    }
    await waitFor(() => errorsOf(client).length >= ids.length, 20_000)
    const errors = errorsOf(client)
    expect(errors.map((e) => e.clientMsgId)).toEqual(ids)
    expect(errors.every((e) => e.code === ProtocolErrorCode.UNSPECIFIED)).toBe(true)
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)

    // The budget was never touched: a real turn right after still runs.
    client.send({
      payload: { case: 'chatInput', value: { scope: 'home', text: 'go', clientMsgId: 'ok-1' } },
    })
    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > 0, 20_000)
    expect(errorsOf(client)).toHaveLength(ids.length)
    client.close()
  }, 120_000)

  it('a host without the image store keeps its socket and refuses images by name (5E)', async () => {
    // `sharp` is native; a platform where it fails to load loses this row. The
    // device socket used to hard-inject it, so every device went dark with it.
    host = await bootTestHost({ reply: 'ok', patch: [{ id: 'attachment-local', disabled: true }] })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'look at this',
          clientMsgId: 'msg-no-store',
          imageData: ONE_PX_PNG,
          imageMimeType: 'image/png',
        },
      },
    })
    const error = await client.wait(ofCase('error'), 'no-store refusal')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/cannot store images/)
    expect(error.msg.payload.value.clientMsgId).toBe('msg-no-store')

    // Text chat is untouched by the missing store.
    client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'hello' } } })
    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > 0, 20_000)
    client.close()
  }, 120_000)
})
