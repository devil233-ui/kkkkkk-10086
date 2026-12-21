import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.hoisted(() => vi.fn())

vi.mock('axios', () => ({ default: { get } }))

import { getXiaohongshuID } from '../src/module/platform/xiaohongshu/getid'
import { isXiaohongshuLink, XIAOHONGSHU_LINK_PATTERN } from '../src/module/platform/xiaohongshu/link'

const noteId = '65a1b2c3000000000d00abcd'

describe('小红书与 RedNote 链接识别', () => {
  it.each([
    `https://www.rednote.com/explore/${noteId}`,
    `https://www.rednote.com/discovery/item/${noteId}`,
    `https://www.xiaohongshu.com/explore/${noteId}`,
    'https://xhslink.com/abc',
    'https://xhslink.cn/o/abc'
  ])('识别支持的链接：%s', url => {
    expect(XIAOHONGSHU_LINK_PATTERN.test(url)).toBe(true)
    expect(isXiaohongshuLink(url)).toBe(true)
  })

  it('不把无关域名识别为小红书链接', () => {
    expect(isXiaohongshuLink('https://example.com/explore/65a1b2c3000000000d00abcd')).toBe(false)
  })
})

describe('RedNote 笔记 ID 解析', () => {
  beforeEach(() => {
    get.mockReset()
  })

  it.each([
    [`https://www.rednote.com/explore/${noteId}`, `https://www.rednote.com/explore/${noteId}`],
    [`https://www.rednote.com/discovery/item/${noteId}`, `https://www.rednote.com/discovery/item/${noteId}`],
    [`https://www.xiaohongshu.com/explore/${noteId}`, `https://www.xiaohongshu.com/explore/${noteId}`]
  ])('直接解析 %s 并保留分享令牌', async (input, destination) => {
    get.mockResolvedValue({ request: { res: { responseUrl: `${destination}?xsec_token=note-token` } } })

    await expect(getXiaohongshuID(input, false)).resolves.toEqual({
      type: 'note',
      note_id: noteId,
      xsec_token: 'note-token'
    })
  })

  it('解析短链重定向到 RedNote 后的笔记 ID 和令牌', async () => {
    get.mockResolvedValue({
      request: { res: { responseUrl: `https://www.rednote.com/explore/${noteId}?xsec_token=note-token` } }
    })

    await expect(getXiaohongshuID('https://xhslink.com/abc', false)).resolves.toEqual({
      type: 'note',
      note_id: noteId,
      xsec_token: 'note-token'
    })
  })

  it('解析 redirectPath 中的 RedNote 链接', async () => {
    const destination = `https://www.rednote.com/discovery/item/${noteId}?xsec_token=note-token`
    get.mockResolvedValue({
      request: { res: { responseUrl: `https://www.rednote.com/404?redirectPath=${encodeURIComponent(destination)}` } }
    })

    await expect(getXiaohongshuID('https://www.rednote.com/404', false)).resolves.toEqual({
      type: 'note',
      note_id: noteId,
      xsec_token: 'note-token'
    })
  })
})
