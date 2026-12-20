import { describe, expect, it } from 'vitest'

import { DouyinFetchFailureTracker, DouyinPushFailureTracker } from '@/module/platform/douyin/pushFailure'

const failedRun = (reason = '发送失败') => ({
  attempted: 1,
  failed: 1,
  reasons: [reason]
})

describe('DouyinPushFailureTracker', () => {
  it('only notifies on the third consecutive real failure', () => {
    const tracker = new DouyinPushFailureTracker()

    expect(tracker.record(failedRun()).shouldNotify).toBe(false)
    expect(tracker.record(failedRun()).shouldNotify).toBe(false)
    expect(tracker.record(failedRun()).shouldNotify).toBe(true)
    expect(tracker.record(failedRun()).shouldNotify).toBe(false)
  })

  it('resets after a successful or empty push run', () => {
    const tracker = new DouyinPushFailureTracker()

    tracker.record(failedRun())
    tracker.record(failedRun())
    expect(tracker.record({ attempted: 1, failed: 0, reasons: [] }).consecutiveFailures).toBe(0)
    expect(tracker.record(failedRun()).shouldNotify).toBe(false)

    tracker.record(failedRun())
    expect(tracker.record({ attempted: 0, failed: 0, reasons: [] }).consecutiveFailures).toBe(0)
    expect(tracker.record(failedRun()).shouldNotify).toBe(false)
  })
})

describe('DouyinFetchFailureTracker', () => {
  const allFailed = (failed = 7) => ({ succeeded: 0, failed, reason: '抖音数据获取失败' })

  it('notifies on the third consecutive round where every subscription failed to fetch', () => {
    const tracker = new DouyinFetchFailureTracker()

    expect(tracker.record(allFailed()).shouldNotify).toBe(false)
    expect(tracker.record(allFailed()).shouldNotify).toBe(false)
    expect(tracker.record(allFailed()).shouldNotify).toBe(true)
    // 告警只发一次，风控持续期间不重复打扰
    expect(tracker.record(allFailed()).shouldNotify).toBe(false)
  })

  it('treats a partially successful round as healthy and resets the counter', () => {
    const tracker = new DouyinFetchFailureTracker()

    tracker.record(allFailed())
    tracker.record(allFailed())
    const partial = tracker.record({ succeeded: 1, failed: 6, reason: '抖音数据获取失败' })
    expect(partial.consecutiveFailures).toBe(0)
    expect(partial.shouldNotify).toBe(false)

    expect(tracker.record(allFailed()).shouldNotify).toBe(false)
    expect(tracker.record(allFailed()).shouldNotify).toBe(false)
    expect(tracker.record(allFailed()).shouldNotify).toBe(true)
  })

  it('stays silent when a round had no fetch failures at all', () => {
    const tracker = new DouyinFetchFailureTracker()

    const decision = tracker.record({ succeeded: 7, failed: 0 })
    expect(decision.shouldNotify).toBe(false)
    expect(decision.consecutiveFailures).toBe(0)
  })

  it('re-arms after recovery so a later outage still alerts', () => {
    const tracker = new DouyinFetchFailureTracker()

    for (let i = 0; i < 3; i++) tracker.record(allFailed())
    tracker.record({ succeeded: 7, failed: 0 })

    for (let i = 0; i < 2; i++) expect(tracker.record(allFailed()).shouldNotify).toBe(false)
    expect(tracker.record(allFailed()).shouldNotify).toBe(true)
  })
})
