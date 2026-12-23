import { describe, expect, it } from 'vitest'

import {
  DouyinLoginAlertTracker,
  DouyinWorkFreshnessTracker,
  DOUYIN_LOGIN_REMIND_DAYS,
  DOUYIN_WORK_STALE_DAYS,
  parseDouyinCookieExpiry,
  readDouyinCookieState
} from '@/module/platform/douyin/loginState'

const DAY_MS = 86400000
const ISSUED_AT = 1792678182
const TTL = 5184000
const EXPIRY_MS = (ISSUED_AT + TTL) * 1000

const cookie = `ttwid=1; sid_guard=abc%7C${ISSUED_AT}%7C${TTL}%7CMon%2C%2021-Dec-2026%2014%3A09%3A42%20GMT; sessionid=deadbeef`

describe('parseDouyinCookieExpiry', () => {
  it('parses sid_guard issue time and ttl into an expiry timestamp', () => {
    expect(parseDouyinCookieExpiry(cookie)).toBe(EXPIRY_MS)
  })

  it('returns null when the cookie has no usable sid_guard', () => {
    expect(parseDouyinCookieExpiry('')).toBeNull()
    expect(parseDouyinCookieExpiry('ttwid=1; sessionid=abc')).toBeNull()
    expect(parseDouyinCookieExpiry('sid_guard=broken')).toBeNull()
    expect(parseDouyinCookieExpiry('sid_guard=0%7C0%7Cx')).toBeNull()
  })
})

describe('readDouyinCookieState', () => {
  it('reports days left before expiry and expired after it', () => {
    const before = readDouyinCookieState(cookie, EXPIRY_MS - 2 * DAY_MS)
    expect(before.expired).toBe(false)
    expect(before.daysLeft).toBeCloseTo(2, 5)

    const after = readDouyinCookieState(cookie, EXPIRY_MS + 1000)
    expect(after.expired).toBe(true)
    expect(after.expiryAt).toBe(EXPIRY_MS)
  })
})

describe('DouyinLoginAlertTracker', () => {
  const stateAt = (daysLeft: number) => readDouyinCookieState(cookie, EXPIRY_MS - daysLeft * DAY_MS)

  it('reminds once when the cookie is about to expire, then once after it expired', () => {
    const tracker = new DouyinLoginAlertTracker()

    // 离到期还早：不提醒
    expect(tracker.recordCookie(stateAt(DOUYIN_LOGIN_REMIND_DAYS + 3)).shouldNotify).toBe(false)

    const remind = tracker.recordCookie(stateAt(DOUYIN_LOGIN_REMIND_DAYS - 0.5))
    expect(remind.kind).toBe('expiring')
    expect(remind.shouldNotify).toBe(true)
    // 同一到期时间只提醒一次
    expect(tracker.recordCookie(stateAt(DOUYIN_LOGIN_REMIND_DAYS - 1)).shouldNotify).toBe(false)

    const expired = tracker.recordCookie(stateAt(-0.2))
    expect(expired.kind).toBe('expired')
    expect(expired.shouldNotify).toBe(true)
    expect(tracker.recordCookie(stateAt(-3)).shouldNotify).toBe(false)
  })

  it('re-arms for a new cookie with a later expiry', () => {
    const tracker = new DouyinLoginAlertTracker()
    expect(tracker.recordCookie(stateAt(1)).shouldNotify).toBe(true)

    const renewed = { expiryAt: EXPIRY_MS + 60 * DAY_MS, daysLeft: 1, expired: false }
    expect(tracker.recordCookie(renewed).shouldNotify).toBe(true)
    expect(tracker.recordCookie(renewed).shouldNotify).toBe(false)
  })

  it('does not notify when the cookie carries no sid_guard at all', () => {
    const tracker = new DouyinLoginAlertTracker()
    expect(tracker.recordCookie({ expiryAt: null, daysLeft: null, expired: false }).shouldNotify).toBe(false)
  })

  it('notifies once for a not-logged-in response and re-arms after recovery', () => {
    const tracker = new DouyinLoginAlertTracker()

    expect(tracker.recordNotLoggedIn(true)).toBe(true)
    expect(tracker.recordNotLoggedIn(true)).toBe(false)
    expect(tracker.recordNotLoggedIn(false)).toBe(false)
    expect(tracker.recordNotLoggedIn(true)).toBe(true)
  })

  it('stays silent when the cookie itself is already expired (expiry alert covers it)', () => {
    const tracker = new DouyinLoginAlertTracker()
    expect(tracker.recordNotLoggedIn(true, true)).toBe(false)
  })
})

describe('DouyinWorkFreshnessTracker', () => {
  const now = 1798000000 * 1000
  const createTime = (daysAgo: number) => Math.floor((now - daysAgo * DAY_MS) / 1000)

  it('alerts once when the newest work across all subscriptions is too old', () => {
    const tracker = new DouyinWorkFreshnessTracker()

    expect(tracker.record(createTime(1), now).shouldNotify).toBe(false)

    const stale = tracker.record(createTime(DOUYIN_WORK_STALE_DAYS + 2), now)
    expect(stale.shouldNotify).toBe(true)
    expect(stale.staleDays).toBeGreaterThan(DOUYIN_WORK_STALE_DAYS)
    // 持续陈旧只提醒一次
    expect(tracker.record(createTime(DOUYIN_WORK_STALE_DAYS + 3), now).shouldNotify).toBe(false)
  })

  it('re-arms after fresh works appear and stays silent when there are no works at all', () => {
    const tracker = new DouyinWorkFreshnessTracker()

    expect(tracker.record(createTime(DOUYIN_WORK_STALE_DAYS + 2), now).shouldNotify).toBe(true)
    expect(tracker.record(createTime(0.5), now).shouldNotify).toBe(false)
    expect(tracker.record(createTime(DOUYIN_WORK_STALE_DAYS + 2), now).shouldNotify).toBe(true)

    expect(tracker.record(0, now).shouldNotify).toBe(false)
    expect(tracker.record(0, now).shouldNotify).toBe(false)
  })
})
