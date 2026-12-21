export interface TokenBucket {
  /** True when a token was available and consumed. */
  take(): boolean
}

export interface BucketEntry {
  bucket: TokenBucket
  /** Timestamp (from the same clock as `now`) this entry was last touched. */
  seen: number
}

/**
 * Drops entries last touched before `now - olderThanMs`: an entry idle
 * that long has already refilled its bucket to capacity, so forgetting
 * it is equivalent to keeping it. Returns a new map; does not mutate
 * `entries`.
 */
export function sweepStale(
  entries: Map<string, BucketEntry>,
  now: number,
  olderThanMs: number,
): Map<string, BucketEntry> {
  const fresh = new Map<string, BucketEntry>()
  for (const [key, entry] of entries) {
    if (now - entry.seen < olderThanMs) {
      fresh.set(key, entry)
    }
  }
  return fresh
}

/** `capacity` tokens, refilled continuously over `refillMs`. */
export function createTokenBucket(
  capacity: number,
  refillMs: number,
  now: () => number = Date.now,
): TokenBucket {
  let tokens = capacity
  let last = now()
  return {
    take() {
      const current = now()
      tokens = Math.min(
        capacity,
        tokens + ((current - last) * capacity) / refillMs,
      )
      last = current
      if (tokens < 1) {
        return false
      }
      tokens -= 1
      return true
    },
  }
}

export interface IpLimiter {
  /** True when the address still had a token; consumes it. */
  take(ip: string): boolean
}

const MAX_TRACKED_IPS = 10_000

/**
 * The key an address is limited under. An IPv6 client usually holds a
 * whole /64 and can pick any address in it, so a per-address bucket
 * would be one bucket per request: v6 addresses are keyed by their /64.
 * An IPv4-mapped v6 address (`::ffff:1.2.3.4`, what a dual-stack socket
 * reports) is keyed as the IPv4 address it carries.
 */
export function ipKey(ip: string): string {
  const address = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address)
  if (mapped?.[1]) {
    return mapped[1]
  }
  if (!address.includes(':')) {
    return address
  }
  const withoutZone = address.split('%')[0] ?? address
  const [head = '', tail] = withoutZone.split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = tail === undefined || tail === '' ? [] : tail.split(':')
  const missing =
    tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length
  const groups = [
    ...headGroups,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...tailGroups,
  ]
  const prefix = groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group || '0', 16).toString(16))
  while (prefix.length < 4) {
    prefix.push('0')
  }
  return `${prefix.join(':')}::/64`
}

/**
 * One token bucket per address (per /64 for IPv6). The table is bounded
 * at MAX_TRACKED_IPS addresses and evicts the least recently seen one
 * to admit a new address: refusing instead would let anyone holding
 * many addresses lock every new visitor out. An evicted address only
 * gets a fresh bucket, which is no more than it would get after a
 * minute of silence.
 */
export function createIpLimiter(
  capacity: number,
  windowMs: number,
  now: () => number = Date.now,
  maxTracked = MAX_TRACKED_IPS,
): IpLimiter {
  // A Map iterates in insertion order: re-inserting on every touch
  // keeps the least recently seen address first.
  const entries = new Map<string, BucketEntry>()
  return {
    take(ip) {
      const key = ipKey(ip)
      const nowMs = now()
      let entry = entries.get(key)
      if (entry) {
        entries.delete(key)
      } else {
        entry = {
          bucket: createTokenBucket(capacity, windowMs, now),
          seen: nowMs,
        }
        while (entries.size >= maxTracked) {
          const oldest = entries.keys().next()
          if (oldest.done) {
            break
          }
          entries.delete(oldest.value)
        }
      }
      entry.seen = nowMs
      entries.set(key, entry)
      return entry.bucket.take()
    },
  }
}
