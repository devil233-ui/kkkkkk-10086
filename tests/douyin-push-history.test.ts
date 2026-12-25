import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listFetch: vi.fn(),
  profileFetch: vi.fn(),
  isAwemePushed: vi.fn(),
  hasHistory: vi.fn(),
  addAwemeCache: vi.fn(),
  config: {
    cookies: { douyin: '' },
    douyin: { push: { parsedynamic: true } },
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
  downloadVideo: vi.fn(),
  Version: { BotName: 'TRSS-Yunzai' },
  processImageUrl: vi.fn(),
  UploadRecord: vi.fn()
}))
vi.mock('@/module/db/index', () => ({
  douyinDB: {
    isAwemePushed: mocks.isAwemePushed,
    hasHistory: mocks.hasHistory,
    addAwemeCache: mocks.addAwemeCache
  },
  cleanOldDynamicCache: vi.fn()
}))
vi.mock('@/module/platform/douyin/index', () => ({
  getDouyinID: vi.fn(),
  douyinProcessVideos: vi.fn(),
  pickDouyinPlayUrl: () => ''
}))
vi.mock('@/module/platform/douyin/api', () => ({ getDouyinData: mocks.listFetch }))
vi.mock('@/module/platform/common/livePhoto', () => ({
  buildLivePhotoMessages: vi.fn(),
  buildLivePhotoTipMessage: vi.fn()
}))
vi.mock('@/module/platform/common/pushList', () => ({ buildPushListGroupInfo: vi.fn() }))
vi.mock('@/runtime/host/common', () => ({
  default: { makeForwardMsg: () => ({ type: 'forward', data: {} }) }
}))

import { DouYinpush } from '@/module/platform/douyin/push'

const logger = {
  warn: vi.fn(), error: vi.fn(), debug: vi.fn(), mark: vi.fn(), info: vi.fn(),
  blue: String, green: String, magenta: String, cyan: String, yellow: String, red: String
}

const createPush = () => {
  const push = new DouYinpush()
  ;(push as unknown as { amagi: unknown }).amagi = { getDouyinData: mocks.profileFetch }
  return push
}

const item = (overrides: Record<string, unknown> = {}) => ({
  switch: true,
  sec_uid: 'test-sec',
  remark: '测试博主',
  group_id: ['test-group:test-bot'],
  pushTypes: ['post'],
  ...overrides
})

const aweme = (id: string) => ({
  aweme_id: id,
  create_time: Math.floor(Date.now() / 1000) - 3600,
  desc: `作品${id}`,
  is_top: 0,
  author: { nickname: '测试博主', sec_uid: '' }
})

const profile = (extra: Record<string, unknown> = {}) => ({
  data: { user: { nickname: '测试博主', avatar_larger: {}, ...extra } }
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('logger', logger)
  mocks.isAwemePushed.mockResolvedValue(false)
  mocks.hasHistory.mockResolvedValue(false)
  mocks.addAwemeCache.mockResolvedValue(undefined)
  mocks.listFetch.mockResolvedValue({ data: { aweme_list: [aweme('1')] } })
  mocks.profileFetch.mockResolvedValue(profile())
})

describe('抖音账号注销后的跳过', () => {
  it('注销标记齐全时跳过整条订阅，不再请求作品列表', async () => {
    mocks.profileFetch.mockResolvedValue(profile({
      special_state_info: { special_state: 1, title: '账号已注销' },
      user_deleted: true
    }))
    const result = await createPush().getDynamicList([item()])
    expect(result).toEqual({})
    expect(mocks.listFetch).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('跳过推送'))
  })

  it('只有状态位没有注销标记时不跳过', async () => {
    mocks.profileFetch.mockResolvedValue(profile({
      special_state_info: { special_state: 1 }
    }))
    const result = await createPush().getDynamicList([item()])
    expect(mocks.listFetch).toHaveBeenCalled()
    expect(Object.keys(result)).toEqual(['post_1'])
  })
})

describe('抖音新订阅群的冷启动历史快照', () => {
  it('喜欢列表新订阅群只推第一条，其余按旧作品标记已读', async () => {
    // 模拟真实表：本轮写下的已读标记会让 hasHistory 立刻变 true
    let hasAny = false
    mocks.hasHistory.mockImplementation(async () => hasAny)
    mocks.addAwemeCache.mockImplementation(async () => { hasAny = true })
    mocks.listFetch.mockResolvedValue({
      data: { aweme_list: [aweme('1'), aweme('2'), aweme('3')] }
    })

    const result = await createPush().getDynamicList([item({ pushTypes: ['favorite'] })])
    expect(Object.keys(result)).toEqual(['favorite_1'])
    expect(mocks.hasHistory).toHaveBeenCalledTimes(1)
    expect(mocks.addAwemeCache).toHaveBeenCalledTimes(2)
  })

  it('老订阅群照常推送列表里的全部作品', async () => {
    mocks.hasHistory.mockResolvedValue(true)
    mocks.listFetch.mockResolvedValue({
      data: { aweme_list: [aweme('1'), aweme('2'), aweme('3')] }
    })

    const result = await createPush().getDynamicList([item({ pushTypes: ['favorite'] })])
    expect(Object.keys(result)).toEqual(['favorite_1', 'favorite_2', 'favorite_3'])
  })

  it('作品列表类型不依赖订阅历史，也不做快照', async () => {
    await createPush().getDynamicList([item()])
    expect(mocks.hasHistory).not.toHaveBeenCalled()
  })
})
