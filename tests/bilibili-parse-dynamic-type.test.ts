import { describe, expect, it } from 'vitest'

import { isParseDynamicEnabled, isParseDynamicTypeAllowed } from '@/module/platform/bilibili/parseDynamicType'

/**
 * B站推送「推送解析动态类型」过滤。
 *
 * 语义对齐上游 36fe326：配置缺省（浅合并读不到）时全部允许，显式空数组一个都不解析。
 */
describe('B站推送解析动态类型过滤', () => {
  it('配置缺省时全部允许（保持加过滤之前的行为）', () => {
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_AV', undefined)).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_DRAW', undefined)).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_ARTICLE', null)).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_DRAW', 'DYNAMIC_TYPE_AV')).toBe(true)
  })

  it('显式空数组一个都不解析', () => {
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_AV', [])).toBe(false)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_DRAW', [])).toBe(false)
  })

  it('只勾选视频动态时图文动态不再二次解析', () => {
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_AV', ['DYNAMIC_TYPE_AV'])).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_DRAW', ['DYNAMIC_TYPE_AV'])).toBe(false)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_ARTICLE', ['DYNAMIC_TYPE_AV'])).toBe(false)
  })

  it('勾选多项时按勾选项放行', () => {
    const configured = ['DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_ARTICLE']
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_AV', configured)).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_ARTICLE', configured)).toBe(true)
    expect(isParseDynamicTypeAllowed('DYNAMIC_TYPE_DRAW', configured)).toBe(false)
  })

  it('总开关关闭时任何类型都不解析，包括专栏', () => {
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_ARTICLE', { parsedynamic: false, parseDynamicTypes: ['DYNAMIC_TYPE_ARTICLE'] })).toBe(false)
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_AV', { parsedynamic: false, parseDynamicTypes: ['DYNAMIC_TYPE_AV'] })).toBe(false)
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_ARTICLE', {})).toBe(false)
  })

  it('只勾选视频动态时专栏不解析（只推卡片），勾选文章动态时才解析', () => {
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_ARTICLE', { parsedynamic: true, parseDynamicTypes: ['DYNAMIC_TYPE_AV'] })).toBe(false)
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_ARTICLE', { parsedynamic: true, parseDynamicTypes: ['DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_ARTICLE'] })).toBe(true)
    expect(isParseDynamicEnabled('DYNAMIC_TYPE_AV', { parsedynamic: true, parseDynamicTypes: ['DYNAMIC_TYPE_AV'] })).toBe(true)
  })
})
