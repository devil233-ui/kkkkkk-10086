import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: {
    upload: {
      compress: false, usegroupfile: false, videoSendMode: 'file', sendbase64: false
    },
    app: {
      removeCache: true, cacheKeepDays: undefined as number | undefined
    }
  },
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  send: vi.fn(),
  preview: vi.fn(),
  scheduleRemove: vi.fn(),
  removeFile: vi.fn(),
  moveToSent: vi.fn((filePath: string) => filePath.replace('/test/', '/test/video-sent/'))
}))

vi.mock('@/module/platform/bilibili/api', () => ({ getBilibiliData: vi.fn() }))
vi.mock('@/module/platform/douyin/api', () => ({ getDouyinData: vi.fn() }))
vi.mock('@/module/utils/Networks', () => ({ Networks: class {}, baseHeaders: {} }))
vi.mock('@/module/utils/FFmpeg', () => ({ mergeFile: vi.fn() }))
vi.mock('@/runtime/host/config', () => ({ default: {} }))
vi.mock('@/module/utils/Render', () => ({ Render: vi.fn() }))
vi.mock('@/module/utils/Version', () => ({ default: { BotName: 'TRSS-Yunzai' } }))
vi.mock('@/module/utils/Config', () => ({ default: mocks.config }))
vi.mock('@/module/platform/common/userAgent', () => ({ buildSharedUserAgentHeader: vi.fn() }))
vi.mock('@/module/utils/Common', () => ({
  default: {
    registerVideoPreview: mocks.preview,
    scheduleVideoRemove: mocks.scheduleRemove,
    removeFile: mocks.removeFile,
    moveVideoToSent: mocks.moveToSent
  }
}))
vi.mock('@/module/utils/ErrorHandler/adapter', () => ({ getAdapterInfo: vi.fn() }))
vi.mock('@/module/utils/ErrorHandler/log-context', () => ({ getActiveLogEntries: vi.fn() }))
vi.mock('@/module/utils/ErrorHandler/render', () => ({
  buildContextLogEntries: vi.fn(), toErrorCardPlatform: vi.fn()
}))
vi.mock('@/module/tooling/build-metadata', () => ({
  getBuildMetadata: vi.fn(), formatBuildTime: vi.fn()
}))

import { uploadFile } from '@/module/utils/Base'
import {
  DAY_MS,
  DEFAULT_VIDEO_KEEP_DAYS,
  MAX_TIMER_DELAY_MS,
  resolveVideoCacheTtlMs,
  resolveVideoKeepDays,
  splitTimerDelay
} from '@/module/utils/cacheRetention'

const registry: Record<string, { pickGroup: (groupId: string) => { sendMsg: typeof mocks.send } }> = {}
const file = { filepath: '/test/video.mp4', totalBytes: 2.2 }
const options = {
  active: true,
  activeOption: { uin: 'test-bot', group_id: 'test-group' },
  targetWaitTimeoutMs: 0
}
const deps = { resolveBotAdapter: () => 'OneBotv11' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.config.app.removeCache = true
  mocks.config.app.cacheKeepDays = undefined
  mocks.send.mockResolvedValue({ message_id: 'video-id' })
  mocks.moveToSent.mockImplementation((filePath: string) => filePath.replace('/test/', '/test/video-sent/'))
  registry['test-bot'] = { pickGroup: () => ({ sendMsg: mocks.send }) }
  vi.stubGlobal('Bot', registry)
  vi.stubGlobal('logger', { mark: vi.fn(), info: mocks.info, warn: mocks.warn, error: mocks.error, debug: vi.fn() })
  vi.stubGlobal('segment', { video: (value: string) => ({ type: 'video', file: value }) })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('视频发送后的保留天数配置', () => {
  it('未配置或非法值回退默认 3 天', () => {
    expect(resolveVideoKeepDays(undefined)).toBe(DEFAULT_VIDEO_KEEP_DAYS)
    expect(resolveVideoKeepDays(0)).toBe(DEFAULT_VIDEO_KEEP_DAYS)
    expect(resolveVideoKeepDays(-1)).toBe(DEFAULT_VIDEO_KEEP_DAYS)
    expect(resolveVideoKeepDays('abc')).toBe(DEFAULT_VIDEO_KEEP_DAYS)
    expect(resolveVideoCacheTtlMs(undefined)).toBe(DEFAULT_VIDEO_KEEP_DAYS * DAY_MS)
  })

  it('按天数换算延时并限制在 1~30 天', () => {
    expect(resolveVideoKeepDays(1)).toBe(1)
    expect(resolveVideoKeepDays(7)).toBe(7)
    expect(resolveVideoKeepDays(999)).toBe(30)
    expect(resolveVideoCacheTtlMs(5)).toBe(5 * DAY_MS)
  })

  it('超过 setTimeout 上限的延时分段调度', () => {
    expect(splitTimerDelay(10 * 60 * 1000)).toEqual([10 * 60 * 1000])
    const steps = splitTimerDelay(30 * DAY_MS)
    expect(steps.length).toBeGreaterThan(1)
    expect(steps.every(step => step <= MAX_TIMER_DELAY_MS)).toBe(true)
    expect(steps.reduce((sum, step) => sum + step, 0)).toBe(30 * DAY_MS)
  })

  it('发送成功后挪入保留目录并按保留天数安排删除', async () => {
    expect(await uploadFile({}, file, '', options, deps)).toBe(true)
    expect(mocks.moveToSent).toHaveBeenCalledWith('/test/video.mp4')
    expect(mocks.preview).toHaveBeenCalledWith('/test/video.mp4', true, 3 * DAY_MS)
    expect(mocks.preview).toHaveBeenCalledWith('/test/video-sent/video.mp4', true, 3 * DAY_MS)
    expect(mocks.scheduleRemove).toHaveBeenCalledWith('/test/video-sent/video.mp4', 3 * DAY_MS)
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('将在 3 天后删除'))
  })

  it('发送失败时不挪入保留目录，也不安排删除', async () => {
    mocks.send.mockRejectedValue(new Error('send failed'))
    expect(await uploadFile({}, file, '', options, deps)).toBe(false)
    expect(mocks.moveToSent).not.toHaveBeenCalled()
    expect(mocks.scheduleRemove).not.toHaveBeenCalled()
  })

  it('面板改天数后按新天数执行', async () => {
    mocks.config.app.cacheKeepDays = 7
    expect(await uploadFile({}, file, '', options, deps)).toBe(true)
    expect(mocks.scheduleRemove).toHaveBeenCalledWith('/test/video-sent/video.mp4', 7 * DAY_MS)
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('将在 7 天后删除'))
  })

  it('关闭删除视频缓存时不安排删除', async () => {
    mocks.config.app.removeCache = false
    expect(await uploadFile({}, file, '', options, deps)).toBe(true)
    expect(mocks.scheduleRemove).not.toHaveBeenCalled()
  })
})
