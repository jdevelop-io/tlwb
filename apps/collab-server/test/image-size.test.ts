import { createCanvas } from '@napi-rs/canvas'
import { describe, expect, it } from 'vitest'
import { readImageSize } from '../src/image-size'

describe('readImageSize', () => {
  const canvas = createCanvas(321, 123)
  canvas.getContext('2d').fillRect(0, 0, 10, 10)

  it.each([
    ['image/png', 'png'],
    ['image/jpeg', 'jpeg'],
    ['image/webp', 'webp'],
    ['image/avif', 'avif'],
  ] as const)(
    'reads %s dimensions from real encoder output',
    (mime, format) => {
      const bytes = new Uint8Array(
        canvas.encodeSync(format as Parameters<typeof canvas.encodeSync>[0]),
      )
      expect(readImageSize(bytes, mime)).toEqual({ width: 321, height: 123 })
    },
  )

  it('reads a GIF logical screen', () => {
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x41, 0x01, 0x7b, 0x00,
    ])
    expect(readImageSize(gif, 'image/gif')).toEqual({ width: 321, height: 123 })
  })

  it('returns null for bytes that do not match the declared type', () => {
    const png = new Uint8Array(canvas.encodeSync('png'))
    expect(readImageSize(png, 'image/jpeg')).toBeNull()
    expect(readImageSize(new Uint8Array([1, 2, 3]), 'image/png')).toBeNull()
    expect(readImageSize(png, 'image/svg+xml')).toBeNull()
  })
})
