import { describe, expect, it, vi } from 'vitest'
import {
  createHostedBoard,
  fetchAsset,
  ServerError,
  socketUrl,
  uploadAsset,
} from '../../src/board/session/server'

function respond(status: number, body?: unknown, type = 'application/json') {
  return vi.fn(
    async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': type },
      }),
  ) as unknown as typeof fetch
}

describe('server client', () => {
  it('creates a hosted board with a relative POST', async () => {
    const fetchFn = respond(201, { boardId: 'b', editKey: 'e', viewKey: 'v' })
    expect(await createHostedBoard(fetchFn)).toEqual({
      boardId: 'b',
      editKey: 'e',
      viewKey: 'v',
    })
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit]
    expect(url).toBe('/api/boards')
    expect(init.method).toBe('POST')
  })

  it('throws a ServerError carrying the status', async () => {
    await expect(createHostedBoard(respond(429))).rejects.toBeInstanceOf(
      ServerError,
    )
    await expect(createHostedBoard(respond(429))).rejects.toMatchObject({
      status: 429,
    })
  })

  it('uploads an asset with the edit key and its content type', async () => {
    const fetchFn = respond(201)
    await uploadAsset(
      'b',
      'h',
      new Blob(['x'], { type: 'image/png' }),
      'e',
      fetchFn,
    )
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit]
    expect(url).toBe('/api/boards/b/assets/h')
    expect(init.method).toBe('PUT')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer e')
    expect(new Headers(init.headers).get('content-type')).toBe('image/png')
  })

  it('retries an upload the server rate limited, then gives up', async () => {
    const statuses = [429, 503, 201]
    const fetchFn = vi.fn(
      async () => new Response(null, { status: statuses.shift() ?? 500 }),
    ) as unknown as typeof fetch
    const waits: number[] = []
    const wait = async (ms: number) => {
      waits.push(ms)
    }
    const blob = new Blob(['x'], { type: 'image/png' })
    await uploadAsset('b', 'h', blob, 'e', fetchFn, wait)
    expect(waits).toEqual([2_000, 4_000])

    const always = vi.fn(
      async () => new Response(null, { status: 429 }),
    ) as unknown as typeof fetch
    await expect(
      uploadAsset('b', 'h', blob, 'e', always, wait),
    ).rejects.toMatchObject({ status: 429 })
    await expect(
      uploadAsset('b', 'h', blob, 'e', respond(413), wait),
    ).rejects.toMatchObject({ status: 413 })
  })

  it('fetches an asset and answers null on 404', async () => {
    const found = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    ) as unknown as typeof fetch
    const blob = await fetchAsset('b', 'h', 'v', found)
    expect(blob?.type).toBe('image/png')
    expect(await fetchAsset('b', 'h', 'v', respond(404))).toBeNull()
  })

  it('derives the socket url from the page origin', () => {
    expect(socketUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/ws',
    )
    expect(socketUrl({ protocol: 'https:', host: 'tlwb.app' })).toBe(
      'wss://tlwb.app/ws',
    )
  })
})
