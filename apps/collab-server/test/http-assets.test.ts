import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'
import { putAsset } from '../src/db/assets'
import { connectDatabase } from '../src/db/client'
import { createApp } from '../src/http'
import { createRooms } from '../src/rooms'

const url = process.env.DATABASE_URL as string
let database: Awaited<ReturnType<typeof connectDatabase>>
let app: ReturnType<typeof createApp>

beforeAll(async () => {
  database = await connectDatabase(url)
  const config = loadConfig({
    DATABASE_URL: url,
    CORS_ORIGIN: 'http://a',
    MAX_ASSET_BYTES: '64',
    // Every board here is created without a forwarded-for header, so
    // they all key on the same bucket: the default of 10 per minute
    // would tip this file into 429 as it grows.
    CREATE_LIMIT_PER_MIN: '1000',
    ASSET_UPLOADS_PER_MIN: '1000',
    MAX_BOARD_ASSETS: '3',
    MAX_IMAGE_PIXELS: '10000',
  })
  app = createApp({
    db: database.db,
    config,
    rooms: createRooms({ db: database.db, config }),
  })
})

afterAll(async () => {
  await database.close()
})

async function board() {
  const response = await app.request('http://server/boards', { method: 'POST' })
  return (await response.json()) as {
    boardId: string
    editKey: string
    viewKey: string
  }
}

/** A PNG signature and IHDR declaring the given size: all the server reads. */
function png(width: number, height: number, salt = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(30)
  out.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  const view = new DataView(out.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  out[29] = salt
  return out
}

const bytes = png(1, 1)
const hash = createHash('sha256').update(bytes).digest('hex')

function put(
  boardId: string,
  key: string,
  body: Uint8Array<ArrayBuffer>,
  type = 'image/png',
  at = hash,
) {
  return app.request(`http://server/boards/${boardId}/assets/${at}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${key}`, 'content-type': type },
    body,
  })
}

function get(boardId: string, key: string, at = hash) {
  return app.request(`http://server/boards/${boardId}/assets/${at}`, {
    headers: { authorization: `Bearer ${key}` },
  })
}

describe('assets', () => {
  it('stores with the edit key, serves with either key, immutable', async () => {
    const { boardId, editKey, viewKey } = await board()
    expect((await put(boardId, editKey, bytes)).status).toBe(201)
    expect((await put(boardId, editKey, bytes)).status).toBe(200)
    const response = await get(boardId, viewKey)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('cache-control')).toBe(
      'private, max-age=31536000, immutable',
    )
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect((await get(boardId, editKey)).status).toBe(200)
  })

  it('refuses the view key on PUT and a wrong key on GET', async () => {
    const { boardId, editKey, viewKey } = await board()
    expect((await put(boardId, viewKey, bytes)).status).toBe(401)
    await put(boardId, editKey, bytes)
    expect((await get(boardId, 'nope')).status).toBe(401)
    const missing = await app.request(
      `http://server/boards/${boardId}/assets/${hash}`,
    )
    expect(missing.status).toBe(401)
  })

  it('answers 400 on a hash mismatch, 415 on a non-image, 413 past the limit, 404 when absent', async () => {
    const { boardId, editKey } = await board()
    expect(
      (await put(boardId, editKey, bytes, 'image/png', 'a'.repeat(64))).status,
    ).toBe(400)
    expect((await put(boardId, editKey, bytes, 'text/plain')).status).toBe(415)
    const big = new Uint8Array(65)
    const bigHash = createHash('sha256').update(big).digest('hex')
    expect(
      (await put(boardId, editKey, big, 'image/png', bigHash)).status,
    ).toBe(413)
    expect((await get(boardId, editKey)).status).toBe(404)
    expect((await get(randomUUID(), editKey)).status).toBe(401)
  })

  it('refuses a scriptable image type', async () => {
    const { boardId, editKey } = await board()
    // An SVG served from the API origin executes script in the browser.
    expect((await put(boardId, editKey, bytes, 'image/svg+xml')).status).toBe(
      415,
    )
    expect(
      (await put(boardId, editKey, bytes, 'image/svg+xml; charset=utf-8'))
        .status,
    ).toBe(415)
    expect((await put(boardId, editKey, bytes, 'image/anything')).status).toBe(
      415,
    )
  })

  it('stores the media type without the parameters the client sent', async () => {
    const { boardId, editKey, viewKey } = await board()
    expect(
      (await put(boardId, editKey, bytes, 'IMAGE/PNG; charset=binary')).status,
    ).toBe(201)
    expect((await get(boardId, viewKey)).headers.get('content-type')).toBe(
      'image/png',
    )
  })

  it('never serves a stored type outside the raster allowlist', async () => {
    const { boardId, editKey } = await board()
    // Bypasses the PUT handler's own normalisation entirely, as a row
    // written before it existed would have been: a scriptable type
    // stored directly through the DB layer.
    await putAsset(database.db, {
      boardId,
      hash,
      mime: 'text/html',
      bytes,
    })
    const response = await get(boardId, editKey)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(
      'application/octet-stream',
    )
  })

  it('refuses an image whose header declares too many pixels, or none', async () => {
    const { boardId, editKey } = await board()
    const bomb = png(60_000, 60_000)
    const bombHash = createHash('sha256').update(bomb).digest('hex')
    expect(
      (await put(boardId, editKey, bomb, 'image/png', bombHash)).status,
    ).toBe(422)
    const junk = new Uint8Array([1, 2, 3])
    const junkHash = createHash('sha256').update(junk).digest('hex')
    expect(
      (await put(boardId, editKey, junk, 'image/png', junkHash)).status,
    ).toBe(422)
    // A PNG labelled as a JPEG has no readable JPEG header either.
    expect((await put(boardId, editKey, bytes, 'image/jpeg')).status).toBe(422)
  })

  it('caps the number of images one board stores', async () => {
    const { boardId, editKey } = await board()
    for (let salt = 1; salt <= 3; salt += 1) {
      const image = png(1, 1, salt)
      const at = createHash('sha256').update(image).digest('hex')
      expect((await put(boardId, editKey, image, 'image/png', at)).status).toBe(
        201,
      )
    }
    const fourth = png(1, 1, 4)
    const at = createHash('sha256').update(fourth).digest('hex')
    expect((await put(boardId, editKey, fourth, 'image/png', at)).status).toBe(
      413,
    )
    // An image the full board already holds is still accepted.
    const again = png(1, 1, 2)
    const againAt = createHash('sha256').update(again).digest('hex')
    expect(
      (await put(boardId, editKey, again, 'image/png', againAt)).status,
    ).toBe(200)
  })
})

describe('asset upload rate limit', () => {
  it('limits uploads per address, before reading the body', async () => {
    const limited = createApp({
      db: database.db,
      config: loadConfig({
        DATABASE_URL: url,
        CORS_ORIGIN: 'http://a',
        ASSET_UPLOADS_PER_MIN: '2',
      }),
      rooms: createRooms({
        db: database.db,
        config: loadConfig({ DATABASE_URL: url, CORS_ORIGIN: 'http://a' }),
      }),
    })
    const statuses: number[] = []
    for (let i = 0; i < 3; i += 1) {
      const response = await limited.request(
        `http://server/boards/${randomUUID()}/assets/${hash}`,
        {
          method: 'PUT',
          headers: { authorization: 'Bearer x', 'content-type': 'image/png' },
          body: bytes,
        },
      )
      statuses.push(response.status)
    }
    expect(statuses).toEqual([401, 401, 429])
  })
})
