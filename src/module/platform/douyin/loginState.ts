/**
 * 抖音 Cookie 登录态检测与告警去重。
 *
 * 背景（2026-12-22 零推送）：Cookie 里的 sid_guard 在 12-21 22:09 到期后，
 * 作品列表接口仍然 success=true 并返回旧作品（附带 guide_login_tip_exist=true），
 * 既有的「取数抛错」「发送失败」两条告警通道都统计不到，主人整晚没收到任何提醒。
 * 这里补三件事：按 sid_guard 到期时间提前提醒、接口提示未登录时提醒、列表整体陈旧时提醒。
 */

export const DOUYIN_LOGIN_REMIND_DAYS = 2
export const DOUYIN_WORK_STALE_DAYS = 3
const DAY_MS = 86400000

export interface DouyinCookieLoginState {
  /** sid_guard 到期时间（毫秒）；Cookie 里没有可解析的 sid_guard 时为 null */
  expiryAt: number | null
  /** 距到期还剩多少天（负数表示已过期）；解析不到时为 null */
  daysLeft: number | null
  expired: boolean
}

/** 解析 Cookie 里 sid_guard 的到期时间：`<sid>|<签发秒>|<有效期秒>|<GMT 时间>` */
export const parseDouyinCookieExpiry = (cookie: string | undefined): number | null => {
  if (!cookie) return null
  const match = /(?:^|;\s*)sid_guard=([^;]+)/.exec(cookie)
  if (!match) return null
  const [, issuedAt, lifetime] = decodeURIComponent(match[1]).split('|')
  const issued = Number(issuedAt)
  const ttl = Number(lifetime)
  if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0 || ttl <= 0) return null
  return (issued + ttl) * 1000
}

export const readDouyinCookieState = (cookie: string | undefined, now = Date.now()): DouyinCookieLoginState => {
  const expiryAt = parseDouyinCookieExpiry(cookie)
  if (expiryAt === null) return { expiryAt: null, daysLeft: null, expired: false }
  return {
    expiryAt,
    daysLeft: (expiryAt - now) / DAY_MS,
    expired: expiryAt <= now
  }
}

export type DouyinLoginAlertKind = 'expiring' | 'expired' | 'not-logged-in'

export interface DouyinLoginAlertDecision {
  kind: DouyinLoginAlertKind | null
  expiryAt: number | null
  daysLeft: number | null
  shouldNotify: boolean
}

/**
 * 登录态告警去重：到期前提醒一次、过期后再提醒一次，重新登录换了到期时间才重新武装。
 * 接口提示未登录则按「恢复后才重新武装」处理，持续失效期间不重复私聊。
 */
export class DouyinLoginAlertTracker {
  private remindedExpiry: number | null = null
  private expiredNotifiedFor: number | null = null
  private notLoggedInNotified = false

  recordCookie (state: DouyinCookieLoginState): DouyinLoginAlertDecision {
    const base = { expiryAt: state.expiryAt, daysLeft: state.daysLeft }
    if (state.expiryAt === null) return { ...base, kind: null, shouldNotify: false }

    if (state.expired) {
      const shouldNotify = this.expiredNotifiedFor !== state.expiryAt
      if (shouldNotify) this.expiredNotifiedFor = state.expiryAt
      return { ...base, kind: 'expired', shouldNotify }
    }

    if (state.daysLeft !== null && state.daysLeft <= DOUYIN_LOGIN_REMIND_DAYS) {
      const shouldNotify = this.remindedExpiry !== state.expiryAt
      if (shouldNotify) this.remindedExpiry = state.expiryAt
      return { ...base, kind: 'expiring', shouldNotify }
    }

    return { ...base, kind: null, shouldNotify: false }
  }

  /**
   * 作品列表接口的 guide_login_tip_exist 标记。
   * Cookie 已过期时由到期提醒负责，避免同一件事发两条私聊。
   */
  recordNotLoggedIn (tip: boolean, cookieExpired = false): boolean {
    if (!tip) {
      this.notLoggedInNotified = false
      return false
    }
    if (cookieExpired || this.notLoggedInNotified) return false
    this.notLoggedInNotified = true
    return true
  }
}

export interface DouyinWorkFreshnessDecision {
  /** 列表里最新作品距今天数；没有作品时为 null */
  staleDays: number | null
  shouldNotify: boolean
}

/** 列表整体陈旧检测：所有订阅里最新的作品也超过 N 天没更新时提醒一次，出现新作品后重新武装。 */
export class DouyinWorkFreshnessTracker {
  private notified = false

  record (newestCreateTime: number, now = Date.now()): DouyinWorkFreshnessDecision {
    if (!newestCreateTime) {
      this.notified = false
      return { staleDays: null, shouldNotify: false }
    }
    const staleDays = (now - newestCreateTime * 1000) / DAY_MS
    if (staleDays < DOUYIN_WORK_STALE_DAYS) {
      this.notified = false
      return { staleDays, shouldNotify: false }
    }
    const shouldNotify = !this.notified
    if (shouldNotify) this.notified = true
    return { staleDays, shouldNotify }
  }
}
