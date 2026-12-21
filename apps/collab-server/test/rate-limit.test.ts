import { describe, expect, it } from 'vitest'
import {
  createIpLimiter,
  createTokenBucket,
  ipKey,
  sweepStale,
} from '../src/rate-limit'

describe('createTokenBucket', () => {
  it('allows the burst, refuses when empty, refills over time', () => {
    let clock = 0
    const bucket = createTokenBucket(3, 3_000, () => clock)
    expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([
      true,
      true,
      true,
    ])
    expect(bucket.take()).toBe(false)
    clock = 1_000
    expect(bucket.take()).toBe(true)
    expect(bucket.take()).toBe(false)
    clock = 10_000
    expect([
      bucket.take(),
      bucket.take(),
      bucket.take(),
      bucket.take(),
    ]).toEqual([true, true, true, false])
  })
})

describe('sweepStale', () => {
  it('drops entries older than the window and keeps fresher ones', () => {
    const entries = new Map([
      ['stale-ip', { bucket: createTokenBucket(1, 1_000), seen: 0 }],
      ['fresh-ip', { bucket: createTokenBucket(1, 1_000), seen: 8_000 }],
    ])
    const swept = sweepStale(entries, 10_000, 5_000)
    expect(swept.has('stale-ip')).toBe(false)
    expect(swept.has('fresh-ip')).toBe(true)
  })
})

describe('createIpLimiter', () => {
  it('gives every address its own bucket', () => {
    let now = 0
    const limiter = createIpLimiter(2, 60_000, () => now)
    expect(limiter.take('a')).toBe(true)
    expect(limiter.take('a')).toBe(true)
    expect(limiter.take('a')).toBe(false)
    expect(limiter.take('b')).toBe(true)
    now = 60_000
    expect(limiter.take('a')).toBe(true)
  })
})

describe('ipKey', () => {
  it('keys IPv4 as itself and IPv4-mapped IPv6 as the IPv4 address', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7')
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
  })

  it('keys IPv6 by its /64', () => {
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(ipKey('::1')).toBe('0:0:0:0::/64')
    expect(ipKey('[2001:DB8:1:2::5]')).toBe('2001:db8:1:2::/64')
  })
})

describe('createIpLimiter bounds', () => {
  it('shares one bucket across a whole IPv6 /64', () => {
    const limiter = createIpLimiter(2, 60_000, () => 0)
    expect(limiter.take('2001:db8:1:2::1')).toBe(true)
    expect(limiter.take('2001:db8:1:2::2')).toBe(true)
    expect(limiter.take('2001:db8:1:2::3')).toBe(false)
    expect(limiter.take('2001:db8:1:3::1')).toBe(true)
  })

  it('evicts the least recently seen address when the table is full', () => {
    const limiter = createIpLimiter(1, 60_000, () => 0, 2)
    expect(limiter.take('a')).toBe(true)
    expect(limiter.take('b')).toBe(true)
    expect(limiter.take('a')).toBe(false) // a is now the most recent
    expect(limiter.take('c')).toBe(true) // evicts b, never refused
    expect(limiter.take('a')).toBe(false) // a kept its empty bucket
    expect(limiter.take('b')).toBe(true) // b starts over
  })
})
