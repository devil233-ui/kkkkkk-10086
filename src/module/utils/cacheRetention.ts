/** 视频发送后在本机保留的默认天数。 */
export const DEFAULT_VIDEO_KEEP_DAYS = 3
/** 视频发送后在本机保留的最大天数。 */
export const MAX_VIDEO_KEEP_DAYS = 30
/** 一天的毫秒数。 */
export const DAY_MS = 24 * 60 * 60 * 1000

/** 把配置里的「视频保留天数」规范化：缺省或非法值回退 3 天，超过上限按上限算。 */
export const resolveVideoKeepDays = (value: unknown): number => {
  const days = Number(value)
  if (!Number.isFinite(days) || days < 1) return DEFAULT_VIDEO_KEEP_DAYS
  return Math.min(Math.floor(days), MAX_VIDEO_KEEP_DAYS)
}

/** 视频发送后的删除延时（毫秒）。 */
export const resolveVideoCacheTtlMs = (value: unknown): number => resolveVideoKeepDays(value) * DAY_MS

/** Node 的 setTimeout 上限约 24.8 天，更长的延时需要分段调度。 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 把总延时拆成不超过 setTimeout 上限的分段。 */
export const splitTimerDelay = (delayMs: number): number[] => {
  const steps: number[] = []
  let remaining = Math.max(0, delayMs)
  do {
    const step = Math.min(remaining, MAX_TIMER_DELAY_MS)
    steps.push(step)
    remaining -= step
  } while (remaining > 0)
  return steps
}
