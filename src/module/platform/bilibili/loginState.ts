/**
 * B站 Cookie 登录态检测与告警去重。
 *
 * 背景（2026-12-29 推送停摆）：B站 Cookie 的 SESSDATA 早已过期，但插件没有任何提醒；
 * 过期后动态列表接口大面积 -352 风控或空列表，既有的「整轮取数失败」告警
 * 要连挂 3 轮才响，而且从告警里看不出是登录态的问题。
 * 这里补两件事：按 SESSDATA 到期时间提前提醒、过期后再提醒一次；
 * 接口明确提示未登录时也提醒（持续失效期间不重复私聊）。
 */

export const BILIBILI_LOGIN_REMIND_DAYS = 2
const DAY_MS = 86400000

export interface BilibiliCookieLoginState {
  /** SESSDATA 到期时间（毫秒）；Cookie 里没有可解析的 SESSDATA 时为 null */
  expiryAt: number | null
  /** 距到期还剩多少天（负数表示已过期）；解析不到时为 null */
  daysLeft: number | null
  expired: boolean
}

/**
 * 解析 Cookie 里 SESSDATA 的到期时间。
 *
 * SESSDATA 是 URL 编码的值，解码后形如 `<会话串>,<到期 unix 秒>,<校验串>`。
 * 用户在面板里直接把整段 Set-Cookie 粘进来时，后面会跟着 `; Path=/; Domain=...`
 * 之类的属性，正则只取第一个 SESSDATA 的值，不受这些属性影响。
 */
export const parseBilibiliCookieExpiry = (cookie: string | undefined): number | null => {
  if (!cookie) return null
  const match = /(?:^|;\s*)SESSDATA=([^;]+)/.exec(cookie)
  if (!match) return null
  let value = match[1]
  try {
    value = decodeURIComponent(value)
  } catch {
    // 不是合法的百分号编码就按原值继续解析
  }
  const expiry = Number(value.split(',')[1])
  if (!Number.isFinite(expiry) || expiry <= 0) return null
  return expiry * 1000
}

export const readBilibiliCookieState = (cookie: string | undefined, now = Date.now()): BilibiliCookieLoginState => {
  const expiryAt = parseBilibiliCookieExpiry(cookie)
  if (expiryAt === null) return { expiryAt: null, daysLeft: null, expired: false }
  return {
    expiryAt,
    daysLeft: (expiryAt - now) / DAY_MS,
    expired: expiryAt <= now
  }
}

export type BilibiliLoginAlertKind = 'expiring' | 'expired' | 'not-logged-in'

export interface BilibiliLoginAlertDecision {
  kind: BilibiliLoginAlertKind | null
  expiryAt: number | null
  daysLeft: number | null
  shouldNotify: boolean
}

/**
 * 登录态告警去重：到期前提醒一次、过期后再提醒一次，重新登录换了到期时间才重新武装。
 * 接口明确提示未登录则按「恢复后才重新武装」处理，持续失效期间不重复私聊。
 */
export class BilibiliLoginAlertTracker {
  private remindedExpiry: number | null = null
  private expiredNotifiedFor: number | null = null
  private notLoggedInNotified = false

  recordCookie (state: BilibiliCookieLoginState): BilibiliLoginAlertDecision {
    const base = { expiryAt: state.expiryAt, daysLeft: state.daysLeft }
    if (state.expiryAt === null) return { ...base, kind: null, shouldNotify: false }

    if (state.expired) {
      const shouldNotify = this.expiredNotifiedFor !== state.expiryAt
      if (shouldNotify) this.expiredNotifiedFor = state.expiryAt
      return { ...base, kind: 'expired', shouldNotify }
    }

    if (state.daysLeft !== null && state.daysLeft <= BILIBILI_LOGIN_REMIND_DAYS) {
      const shouldNotify = this.remindedExpiry !== state.expiryAt
      if (shouldNotify) this.remindedExpiry = state.expiryAt
      return { ...base, kind: 'expiring', shouldNotify }
    }

    return { ...base, kind: null, shouldNotify: false }
  }

  /**
   * 「登录基本信息」接口明确返回未登录（-101 / isLogin=false）时的告警。
   * Cookie 已过期时由到期提醒负责，避免同一件事发两条私聊。
   */
  recordNotLoggedIn (detected: boolean, cookieExpired = false): boolean {
    if (!detected) {
      this.notLoggedInNotified = false
      return false
    }
    if (cookieExpired || this.notLoggedInNotified) return false
    this.notLoggedInNotified = true
    return true
  }
}
