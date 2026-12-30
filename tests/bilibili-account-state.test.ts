import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  biliFetch: vi.fn(),
  isDynamicPushed: vi.fn(),
  config: {
    cookies: { bilibili: '' },
    bilibili: { push: { parsedynamic: true } },
    upload: { filelimit: 200 }
  }
}))

vi.mock('@/module/utils/index', () => ({
  Base: class {},
  baseHeaders: {},
  Networks: class {},
  Render: vi.fn(),
  Config: mocks.config,
  Common: {
    count: (value: unknown) => String(value ?? 0),
    convertTimestampToDateTime: () => ''
  },
  downloadFile: vi.fn(),
  mergeFile: vi.fn(),
  uploadFile: vi.fn(),
  Version: { BotName: 'TRSS-Yunzai' },
  processImageUrl: vi.fn()
}))
vi.mock('@/module/db/index', () => ({
  bilibiliDB: { isDynamicPushed: mocks.isDynamicPushed },
  cleanOldDynamicCache: vi.fn()
}))
vi.mock('@/module/platform/bilibili/bilibili.js', () => ({
  bilibiliProcessVideos: vi.fn(),
  cover: vi.fn(),
  generateDecorationCard: vi.fn(),
  getBilibiliDash: vi.fn(),
  getBilibiliPayload: vi.fn(),
  getvideosize: vi.fn(),
  pickBilibiliStreamUrl: vi.fn(),
  replacetext: vi.fn()
}))
vi.mock('@/module/platform/bilibili/dynamicText.js', () => ({
  applyBilibiliEmojiTable: vi.fn(),
  buildBilibiliArticleCategories: vi.fn(),
  buildBilibiliArticleRichText: vi.fn(),
  buildBilibiliRichTextForwardNodes: vi.fn(),
  formatBilibiliVideoDescRichText: vi.fn(),
  getUsernameMetadata: vi.fn()
}))
vi.mock('@/module/platform/bilibili/richtext-message.js', () => ({
  createBilibiliRichTextForwardMessage: vi.fn()
}))
vi.mock('@/module/platform/bilibili/api.js', () => ({
  getBilibiliData: mocks.biliFetch
}))
vi.mock('@/module/platform/bilibili/genParams.js', () => ({
  checkCk: vi.fn(async () => ({ Status: 'isLogin', isVIP: false, notLoggedIn: false }))
}))
vi.mock('@/module/platform/bilibili/login.js', () => ({
  maybeAutoRefreshBilibiliCredential: vi.fn(async () => {})
}))
vi.mock('@/module/platform/bilibili/videoInfo.js', () => ({
  fetchBilibiliVideoInfo: vi.fn()
}))
vi.mock('@/module/platform/common/livePhoto', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoTipMessage: vi.fn()
}))
vi.mock('@/module/platform/common/pushList', () => ({
  buildPushListGroupInfo: vi.fn()
}))
vi.mock('@/module/platform/bilibili/cardDelivery.js', () => ({
  sendBilibiliCard: vi.fn(),
  withTimeout: vi.fn()
}))
vi.mock('@/module/platform/bilibili/timeoutPolicy.js', () => ({
  bilibiliTimeoutFailures: {},
  resolveBilibiliTimeoutAction: vi.fn()
}))
vi.mock('@/module/platform/bilibili/mediaOutcome.js', () => ({
  buildBilibiliMissedMediaMessage: vi.fn(),
  resolveBilibiliVideoOutcome: vi.fn()
}))
vi.mock('@/module/platform/bilibili/fetchFailure.js', () => ({
  BilibiliFetchFailureTracker: class {
    record (outcome: { succeeded: number, failed: number }) {
      return { shouldNotify: false, consecutiveFailures: outcome.failed, failed: outcome.failed, reason: '' }
    }
  }
}))
vi.mock('@/module/platform/bilibili/parseDynamicType.js', () => ({
  isParseDynamicTypeAllowed: () => true
}))
vi.mock('@/module/utils/messageSend', () => ({
  classifyMessageSendResult: vi.fn(),
  isSendTimeoutError: vi.fn()
}))
vi.mock('@/runtime/host/common', () => ({
  default: { makeForwardMsg: () => ({ type: 'forward', data: {} }) }
}))

import { Bilibilipush } from '@/module/platform/bilibili/push'
import {
  BilibiliAccountState,
  isBilibiliAccountGoneCode,
  isBilibiliDeletedAccountName
} from '@/module/platform/bilibili/accountState'

const logger = {
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  mark: vi.fn(),
  info: vi.fn(),
  blue: String,
  green: String,
  magenta: String,
  cyan: String,
  yellow: String,
  red: String
}

const createPush = () => {
  const push = new Bilibilipush()
  ;(push as unknown as { amagi: unknown }).amagi = { getBilibiliData: mocks.biliFetch }
  return push
}

const item = (hostMid: number) => ({
  switch: true,
  host_mid: hostMid,
  remark: `测试UP${hostMid}`,
  group_id: ['test-group:test-bot'],
  pushTypes: ['video']
})

const dynamicList = (items: unknown[]) => ({ code: 200, data: { data: { items } } })
const profile = (name: string) => ({
  code: 200,
  data: {
    data: {
      card: { name, mid: 1, face: '', attention: 0, vip: {} },
      follower: 0,
      like_num: 0
    }
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('logger', logger)
  mocks.isDynamicPushed.mockResolvedValue(false)
})

describe('B站注销账号判定工具', () => {
  it('名片昵称是「账号已注销」才算注销', () => {
    expect(isBilibiliDeletedAccountName('账号已注销')).toBe(true)
    expect(isBilibiliDeletedAccountName(' 账号已注销 ')).toBe(true)
    expect(isBilibiliDeletedAccountName('账号已注销的小号')).toBe(false)
    expect(isBilibiliDeletedAccountName(undefined)).toBe(false)
  })

  it('-404 表示账号不存在或已注销', () => {
    expect(isBilibiliAccountGoneCode(-404)).toBe(true)
    expect(isBilibiliAccountGoneCode('-404')).toBe(true)
    expect(isBilibiliAccountGoneCode(200)).toBe(false)
    expect(isBilibiliAccountGoneCode(undefined)).toBe(false)
  })

  it('名片复核有缓存期，确认注销后不再复核', () => {
    const state = new BilibiliAccountState(1000)
    expect(state.shouldVerify(1, 0)).toBe(true)
    state.markAlive(1, 0)
    expect(state.shouldVerify(1, 999)).toBe(false)
    expect(state.shouldVerify(1, 1000)).toBe(true)
    state.markDeleted(1)
    expect(state.isDeleted(1)).toBe(true)
    expect(state.shouldVerify(1, 5000)).toBe(false)
  })
})

describe('B站推送跳过已注销账号', () => {
  it('动态列表返回 -404 时跳过该 UP，且不计入取数失败', async () => {
    mocks.biliFetch.mockResolvedValue({ code: -404, message: '啥都木有（-404）' })
    const push = createPush()
    const result = await push.getDynamicList([item(1001)])
    expect(result.willbepushlist).toEqual({})
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('账号已注销'))
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('本轮跳过'))
  })

  it('动态列表为空且名片是「账号已注销」时跳过', async () => {
    mocks.biliFetch.mockImplementation(async (method: string) => {
      if (method === '用户主页动态列表数据') return dynamicList([])
      return profile('账号已注销')
    })
    const result = await createPush().getDynamicList([item(1002)])
    expect(result.willbepushlist).toEqual({})
    expect(mocks.biliFetch).toHaveBeenCalledWith('用户主页数据', { host_mid: 1002, typeMode: 'strict' })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('账号已注销'))
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('动态列表数量为零'))
  })

  it('动态列表为空但名片正常时照旧报空列表', async () => {
    mocks.biliFetch.mockImplementation(async (method: string) => {
      if (method === '用户主页动态列表数据') return dynamicList([])
      return profile('正常UP')
    })
    await createPush().getDynamicList([item(1003)])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('动态列表数量为零'))
  })

  it('确认注销后下一轮直接跳过，不再请求接口', async () => {
    mocks.biliFetch.mockResolvedValue({ code: -404, message: '啥都木有（-404）' })
    const push = createPush()
    await push.getDynamicList([item(1004)])
    const callsAfterFirst = mocks.biliFetch.mock.calls.length
    await push.getDynamicList([item(1004)])
    expect(mocks.biliFetch.mock.calls.length).toBe(callsAfterFirst)
  })
})
