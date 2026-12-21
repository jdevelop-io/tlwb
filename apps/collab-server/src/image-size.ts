/**
 * Pixel dimensions read from an image's header, without decoding it.
 * Every peer decodes an uploaded image into width x height x 4 bytes,
 * so a small file declaring a huge canvas (a decompression bomb) would
 * crash every browser that opens the board: uploads are checked against
 * these dimensions first. Null when the header cannot be read, which
 * the caller treats as a refusal.
 */
export interface ImageSize {
  width: number
  height: number
}

function u16be(b: Uint8Array, i: number): number {
  return ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)
}

function u16le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8)
}

function u24le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16)
}

function u32be(b: Uint8Array, i: number): number {
  return (
    ((b[i] ?? 0) * 2 ** 24 +
      (((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0))) >>>
    0
  )
}

function ascii(b: Uint8Array, i: number, length: number): string {
  return String.fromCharCode(...b.subarray(i, i + length))
}

function png(b: Uint8Array): ImageSize | null {
  // Signature, then the IHDR chunk: length, "IHDR", width, height.
  if (b.length < 24 || ascii(b, 12, 4) !== 'IHDR') {
    return null
  }
  return { width: u32be(b, 16), height: u32be(b, 20) }
}

function gif(b: Uint8Array): ImageSize | null {
  if (b.length < 10) {
    return null
  }
  return { width: u16le(b, 6), height: u16le(b, 8) }
}

function jpeg(b: Uint8Array): ImageSize | null {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      return null
    }
    const marker = b[i + 1] ?? 0
    if (marker === 0xff) {
      i += 1 // fill byte
      continue
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2
      continue
    }
    // Every start-of-frame marker except DHT (c4), JPG (c8) and DAC (cc).
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      return { height: u16be(b, i + 5), width: u16be(b, i + 7) }
    }
    i += 2 + u16be(b, i + 2)
  }
  return null
}

function webp(b: Uint8Array): ImageSize | null {
  if (b.length < 30) {
    return null
  }
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8 ') {
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    const bits =
      (b[21] ?? 0) |
      ((b[22] ?? 0) << 8) |
      ((b[23] ?? 0) << 16) |
      ((b[24] ?? 0) << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 }
  }
  return null
}

interface Box {
  type: string
  /** First byte of the box's content, after its header. */
  start: number
  end: number
}

/** The ISO-BMFF boxes laid out between `start` and `end`. */
function boxes(b: Uint8Array, start: number, end: number): Box[] {
  const found: Box[] = []
  let i = start
  while (i + 8 <= end) {
    let size = u32be(b, i)
    let header = 8
    if (size === 1) {
      // 64-bit size: anything past 2^32 is past this buffer anyway.
      if (u32be(b, i + 8) !== 0) {
        return found
      }
      size = u32be(b, i + 12)
      header = 16
    } else if (size === 0) {
      size = end - i
    }
    if (size < header || i + size > end) {
      return found
    }
    found.push({ type: ascii(b, i + 4, 4), start: i + header, end: i + size })
    i += size
  }
  return found
}

function child(b: Uint8Array, parent: Box, type: string, skip = 0): Box | null {
  return (
    boxes(b, parent.start + skip, parent.end).find(
      (box) => box.type === type,
    ) ?? null
  )
}

function avif(b: Uint8Array): ImageSize | null {
  // meta (a full box: 4 bytes of version and flags) > iprp > ipco holds
  // the item properties, among them one `ispe` (image spatial extent)
  // per image size. An AVIF may carry several (a grid and its tiles, a
  // thumbnail): the largest is what a decoder allocates.
  const file: Box = { type: '', start: 0, end: b.length }
  const meta = child(b, file, 'meta')
  const iprp = meta && child(b, meta, 'iprp', 4)
  const ipco = iprp && child(b, iprp, 'ipco')
  if (!ipco) {
    return null
  }
  let best: ImageSize | null = null
  for (const box of boxes(b, ipco.start, ipco.end)) {
    if (box.type !== 'ispe' || box.end - box.start < 12) {
      continue
    }
    const size = {
      width: u32be(b, box.start + 4),
      height: u32be(b, box.start + 8),
    }
    if (!best || size.width * size.height > best.width * best.height) {
      best = size
    }
  }
  return best
}

export function readImageSize(
  bytes: Uint8Array,
  mime: string,
): ImageSize | null {
  switch (mime) {
    case 'image/png':
      return png(bytes)
    case 'image/gif':
      return gif(bytes)
    case 'image/jpeg':
      return jpeg(bytes)
    case 'image/webp':
      return webp(bytes)
    case 'image/avif':
      return avif(bytes)
    default:
      return null
  }
}
