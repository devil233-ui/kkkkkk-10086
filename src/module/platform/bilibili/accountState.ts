/**
 * B站账号状态：已注销账号的判定与缓存。
 *
 * B站会把注销账号的主页名片昵称固定改成「账号已注销」，名片接口本身照样返回 code 0；
 * 动态列表接口则要么回空列表、要么直接 -404（啥都木有）。推送每轮都会把所有订阅
 * 扫一遍，已注销账号不拦下来就是每轮白打接口，还会刷一条「动态列表数量为零」的错误日志。
 */

/** B站给已注销账号的固定昵称 */
export const BILIBILI_DELETED_ACCOUNT_NAME = '账号已注销'

/** 动态列表接口回 -404：账号不存在或已注销 */
export const isBilibiliAccountGoneCode = (code: unknown): boolean => Number(code) === -404

/** 主页名片昵称是否为已注销账号的固定昵称 */
export const isBilibiliDeletedAccountName = (name: unknown): boolean =>
  typeof name === 'string' && name.trim() === BILIBILI_DELETED_ACCOUNT_NAME

/** 同一个 mid 两次名片复核的最短间隔：避免每轮空列表都去查一次名片 */
export const BILIBILI_ACCOUNT_RECHECK_MS = 6 * 60 * 60 * 1000

/** 已注销账号的判定结果缓存（进程内） */
export class BilibiliAccountState {
  private readonly deleted = new Set<number>()
  private readonly verifiedAt = new Map<number, number>()

  constructor (private readonly recheckMs: number = BILIBILI_ACCOUNT_RECHECK_MS) {}

  /** 是否已确认注销：确认过就不再请求任何接口 */
  isDeleted (mid: number): boolean {
    return this.deleted.has(mid)
  }

  /** 现在要不要去查一次名片确认（注销的不再查，刚查过的也跳过） */
  shouldVerify (mid: number, now: number = Date.now()): boolean {
    if (this.deleted.has(mid)) return false
    const last = this.verifiedAt.get(mid)
    return last === undefined || now - last >= this.recheckMs
  }

  /** 名片确认过、不是注销账号 */
  markAlive (mid: number, now: number = Date.now()): void {
    this.verifiedAt.set(mid, now)
  }

  /** 确认已注销 */
  markDeleted (mid: number): void {
    this.deleted.add(mid)
  }

  /** 清空缓存（测试用） */
  reset (): void {
    this.deleted.clear()
    this.verifiedAt.clear()
  }
}
