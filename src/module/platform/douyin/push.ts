import { Base, baseHeaders, Networks, Render, Config, Common, downloadFile, downloadVideo, Version, processImageUrl, UploadRecord } from '@/module/utils/index'
import type { BaseEvent } from '@/module/utils/Base'
import { cleanOldDynamicCache, douyinDB } from '@/module/db/index'
import type { DouyinFilterPushItem } from '@/module/db/douyin'
import type { DouyinPushType } from '@/types/database'
import type { DouyinPushItem as DouyinPushConfigItem, DouyinWorkType } from '@/types/config'
import type { DouyinIdData } from './getid.js'
import { getDouyinID, douyinProcessVideos, pickDouyinPlayUrl } from './index.js'
import { getDouyinData } from './api.js'
import { buildLivePhotoMessages, buildLivePhotoTipMessage } from '@/module/platform/common/livePhoto'
import { buildPushListGroupInfo } from '@/module/platform/common/pushList'
import { buildDouyinFavoritePayload, buildDouyinRecommendPayload } from './listCard.js'
import { buildDouyinLivePayload, type DouyinLiveItem, type DouyinRoomData } from './live.js'
import { getDouyinWorkCoverUrl, isDouyinArticle, isDouyinImage, isDouyinVideo } from './workType.js'
import { resolveDouyinMusicUrl } from './helpers.js'
import { classifyMessageSendResult, isSendTimeoutError } from '@/module/utils/messageSend'
import common from '@/runtime/host/common'
import {
  DouyinPushFailureTracker,
  DouyinFetchFailureTracker,
  type DouyinFetchFailureDecision,
  type DouyinPushRunSummary
} from './pushFailure.js'
import {
  DouyinLoginAlertTracker,
  DouyinWorkFreshnessTracker,
  readDouyinCookieState,
  type DouyinLoginAlertKind
} from './loginState.js'

/**
 * @typedef {import('@ikenxuan/amagi').ApiResponse} ApiResponse
 * @typedef {import('@ikenxuan/amagi').DySearchInfo} DySearchInfo
 * @typedef {import('@ikenxuan/amagi').DyUserInfo} DyUserInfo
 * @typedef {import('@ikenxuan/amagi').DyUserLiveVideos} DyUserLiveVideos
 */

/**
 * 下载文件选项
 * @typedef {import('../../utils/Base.js').downloadFileOptions} downloadFileOptions
 */

/**
 * 定义推送列表项的接口
 * @typedef {import('../../utils/Config.js').douyinPushItem} douyinPushItem
 */

/**
 * 作品详情信息
 * @typedef {Record<string, unknown>} DetailData
 * @property {import('@ikenxuan/amagi').ApiResponse<import('@ikenxuan/amagi').DyUserInfo>} user_info - 博主主页信息
 * @property {{ liveStatus: 'open' | 'close', isChanged: boolean, isliving: boolean }} [liveStatus] - 直播状态信息
 * @property {import('@ikenxuan/amagi').ApiResponse<import('@ikenxuan/amagi').DyUserLiveVideos>} [live_data] - 直播数据
 */

/**
 * @typedef {Object} DouyinPushItem
 * @property {string} remark - 博主的昵称
 * @property {string} sec_uid - 博主UID
 * @property {number} create_time - 作品发布时间
 * @property {Array<{groupId: string, botId: string}>} targets - 要推送到的群组和机器人ID
 * @property {'post'|'favorite'|'recommend'|'live'} [pushType] - 推送类型
 * @property {DetailData} Detail_Data - 作品详情信息
 * @property {string} avatar_img - 博主头像url
 * @property {boolean} living - 是否正在直播
 * @exports DouyinPushItem
 */

/**
 * 推送列表的类型定义
 * @typedef {Record<string, DouyinPushItem>} WillBePushList
 */

/**
 * 抖音基础请求头配置
 * @type {downloadFileOptions['headers']}
 */
const douyinBaseHeaders = {
  ...baseHeaders,
  Referer: 'https://www.douyin.com',
  Cookie: Config.cookies.douyin
}

const DOUYIN_CARD_SEND_TIMEOUT = 30_000
const DOUYIN_MEDIA_SEND_TIMEOUT = 180_000
let activePushTask: Promise<boolean | void> | undefined
let activePushStartedAt = 0
const scheduledPushFailureTracker = new DouyinPushFailureTracker()
/** 取数（订阅数据获取）连续失败计数，与发送失败分开统计，见 DouyinFetchFailureTracker */
const scheduledFetchFailureTracker = new DouyinFetchFailureTracker()
/** 登录态提醒去重：到期前提醒一次、过期后一次，接口提示未登录按恢复后重新武装 */
const scheduledLoginAlertTracker = new DouyinLoginAlertTracker()
/** 作品列表整体陈旧检测（所有订阅最新作品都超过 N 天没更新） */
const scheduledWorkFreshnessTracker = new DouyinWorkFreshnessTracker()

const emptyPushRunSummary = (): DouyinPushRunSummary => ({ attempted: 0, failed: 0, reasons: [] })

const summarizeFailure = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 160) || '未知错误'
}

/**
 * 卡片描述的换行处理：模板用 dangerouslySetInnerHTML 渲染 desc，HTML 里 `\n`
 * 不会换行，实测整段文案挤成一行（对比抖音 App 原文的三段排版）。
 *
 * 先做完整 HTML 转义再放行 `<br>`：desc 来自抖音接口原文，里面可能出现
 * `<`、`&` 之类的字符，直接拼 HTML 等于把接口文本当模板执行。
 */
const escapeHtml = (text: string): string => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')

export const descToCardHtml = (text: string): string => escapeHtml(text).replace(/\r\n|\n|\r/g, '<br>')

/**
 * 推送解析的作品类型是否命中配置。
 * parsedynamic 是总开关；parseDynamicTypes 未配置（旧配置）时保持原有行为全部解析，
 * 配置为空数组时一个都不解析。
 */
const isParseDynamicTypeAllowed = (workType: DouyinWorkType): boolean => {
  const configured = Config.douyin?.push?.parseDynamicTypes
  if (!Array.isArray(configured)) return true
  return configured.includes(workType)
}

const sendScheduledPushFailureWarning = (summary: DouyinPushRunSummary, consecutiveFailures: number): void => {
  const reasons = summary.reasons.slice(0, 3).join('；') || '未提供具体原因'
  const message = [
    '抖音推送连续 3 轮存在实际发送失败',
    `失败任务：${summary.failed}/${summary.attempted}（连续第 ${consecutiveFailures} 轮）`,
    `示例：${reasons}`,
    '请检查机器人在线状态、群权限、网络或渲染资源。'
  ].join('\n')

  Promise.resolve().then(() => Bot?.sendMasterMsg(message)).catch(error => {
    logger.warn(`[抖音推送] 发送失败告警给主人失败: ${summarizeFailure(error)}`)
  })
}

/**
 * 整轮订阅取数失败的私聊告警。
 *
 * 与发送失败告警互补：取数阶段全军覆没时没有任何作品进入发送阶段，
 * 发送通道永远不会触发。这里在连续 N 轮全部订阅都取不到数据时提醒一次，
 * 恢复后自动静默（tracker 见 DouyinFetchFailureTracker）。
 */
const sendScheduledFetchFailureWarning = (decision: DouyinFetchFailureDecision): void => {
  const message = [
    `抖音推送连续 ${decision.consecutiveFailures} 轮无法获取订阅数据`,
    `本轮失败订阅：${decision.failed} 个（无一成功）`,
    `最近错误：${decision.reason || '未知错误'}`,
    '常见原因是抖音接口风控或签名失效（ck 未必过期）；恢复后本轮告警自动停止。'
  ].join('\n')

  Promise.resolve().then(() => Bot?.sendMasterMsg(message)).catch(error => {
    logger.warn(`[抖音推送] 取数失败告警给主人失败: ${summarizeFailure(error)}`)
  })
}

/**
 * 登录态相关的私聊提醒（到期前提醒 / 已过期 / 接口提示未登录 / 列表整体陈旧）。
 *
 * 这三类情况都不会抛错：接口照样 success=true 并返回旧作品，既有的
 * 「取数失败」「发送失败」两条通道统计不到，所以单独一条通道提醒主人。
 */
const sendDouyinLoginWarning = (
  kind: DouyinLoginAlertKind | 'stale',
  expiryAt: number | null,
  daysLeft: number | null
): void => {
  const expiryText = expiryAt ? Common.convertTimestampToDateTime(expiryAt / 1000) : '未知'
  let lines: string[]
  if (kind === 'expiring') {
    lines = [
      '抖音登录凭证即将过期',
      `到期时间：${expiryText}（约 ${Math.max(1, Math.ceil(daysLeft ?? 0))} 天后）`,
      '请提前在群里发送 #抖音登录 重新扫码；过期后抖音推送会停止，过期期间发布的作品不会补推。'
    ]
  } else if (kind === 'expired') {
    lines = [
      '抖音登录凭证已过期',
      `到期时间：${expiryText}`,
      '抖音推送已停止，请发送 #抖音登录 重新扫码；过期期间发布的作品不会补推。'
    ]
  } else if (kind === 'not-logged-in') {
    lines = [
      '抖音接口提示当前未登录',
      'Cookie 可能已失效，抖音推送已停止，请发送 #抖音登录 重新扫码。'
    ]
  } else {
    lines = [
      '抖音作品列表长时间没有新作品',
      `所有订阅里最新的作品发布于：${expiryText}（约 ${Math.floor(daysLeft ?? 0)} 天前）`,
      '可能是登录失效或接口异常，请检查 Cookie；确认后发送 #抖音登录 重新扫码。'
    ]
  }

  Promise.resolve().then(() => Bot?.sendMasterMsg(lines.join('\n'))).catch(error => {
    logger.warn(`[抖音推送] 登录态告警给主人失败: ${summarizeFailure(error)}`)
  })
}

/** 单条视频漏发记录：卡片已送达、只有视频没跟上 */
interface DouyinVideoMissRecord {
  remark: string
  awemeId: string
  groupId: string
  reason: string
}

/**
 * 本轮推送结束后把视频漏发明细私聊主人。
 *
 * 只汇总、不重发：卡片已经按去重语义送达群里，这里补一条私聊让主人知道
 * 「卡片后面的视频没跟上」，fire-and-forget，不阻塞也不计入连续失败告警。
 * 同一轮多条漏发合并成一条私聊，最多列 5 条，超出只报总数。
 */
const sendVideoMissedWarning = (records: DouyinVideoMissRecord[]): void => {
  const shown = records.slice(0, 5)
  const lines = shown.map(record =>
    `· ${record.remark} 的作品 https://www.douyin.com/video/${record.awemeId}（群${record.groupId}）：${record.reason}`
  )
  if (records.length > shown.length) lines.push(`……等共 ${records.length} 条`)
  const message = [
    '抖音推送有作品的视频未发出（卡片已送达）',
    ...lines,
    '可检查机器人连接状态与上传日志；按策略不重发卡片，视频不补推。'
  ].join('\n')

  Promise.resolve().then(() => Bot?.sendMasterMsg(message)).catch(error => {
    logger.warn(`[抖音推送] 视频漏发告警给主人失败: ${summarizeFailure(error)}`)
  })
}

/** 抖音推送支持的类型，与数据库层共用同一套字面量 */
export type { DouyinPushType } from '@/types/database'

/** 作品里的话题标签 */
interface DouyinTextExtra {
  hashtag_name?: string
}

/** 作品背景音乐，取播放地址时用到的字段 */
interface DouyinMusic {
  play_url?: { uri?: string }
  /** 原曲信息，抖音以 JSON 字符串下发 */
  extra?: string
}

/** 图集中的单张 Live 图，取视频地址时用到的字段 */
interface DouyinLiveImageItem {
  /** 静态图为 2/缺省，实况图 4/6；接口实测会返回 null */
  clip_type?: number | null
  url_list?: string[]
  video?: {
    play_addr_h264?: { uri?: string }
    play_addr?: { uri?: string }
  }
}

interface DouyinPushEvent extends BaseEvent {
  group_id?: string | number
  groupId?: string | number
  self_id?: string | number
  selfId?: string | number
  group_name?: string
  msg?: string
}

interface PushTarget {
  groupId: string
  botId: string
}

interface DouyinAvatar {
  uri?: string
  url_list?: string[]
}

interface DouyinUser {
  sec_uid?: string
  unique_id?: string
  short_id?: string
  nickname?: string
  avatar_larger?: DouyinAvatar
  follower_count?: number
  total_favorited?: number
  following_count?: number
  live_status?: number
  room_data?: string
  room_id_str?: string
}

interface DouyinProfileUser extends DouyinUser {
  nickname: string
  avatar_larger: DouyinAvatar
  /** 账号已注销/封禁时抖音返回 special_state=1，配合 user_deleted 判定 */
  special_state_info?: { special_state?: number, title?: string }
  user_deleted?: boolean
}

interface DouyinProfileResponse {
  data: { user: DouyinProfileUser }
}

interface DouyinSearchUser extends DouyinUser {
  user_info?: DouyinUser
}

interface DouyinSearchCard {
  card_unique_name?: string
  user_list?: DouyinSearchUser[]
}

interface DouyinSearchResponse {
  data?: DouyinSearchCard[] | { user_list?: DouyinSearchUser[] }
}

interface DouyinVideoAddress {
  uri?: string
  url_list?: string[]
}

interface DouyinBitRate {
  play_addr: DouyinVideoAddress
}

interface DouyinAweme {
  aweme_id: string
  create_time: number
  is_top?: number
  author?: DouyinUser
  share_url?: string
  desc?: string
  statistics?: {
    digg_count?: number
    comment_count?: number
    share_count?: number
    collect_count?: number
  }
  video?: {
    play_addr?: DouyinVideoAddress
    play_addr_h264?: DouyinVideoAddress | null
    bit_rate?: DouyinBitRate[] | null
  }
  music?: DouyinMusic
  images?: DouyinLiveImageItem[]
}

interface DouyinLiveInfo {
  data?: {
    data?: DouyinLiveItem[] | DouyinLivePayload
    partition_road_map?: { partition?: { title?: string } }
  }
}

interface DouyinLivePayload {
  data?: DouyinLiveItem[]
  partition_road_map?: { partition?: { title?: string } }
}

interface DouyinDetailData extends Omit<DouyinAweme, 'aweme_id' | 'create_time'> {
  aweme_id?: string
  create_time?: number
  user_info: DouyinProfileResponse
  source_user_info?: DouyinProfileResponse
  room_data?: DouyinRoomData
  live_data?: DouyinLiveInfo
  liveStatus?: { liveStatus: 'open' | 'close', isChanged?: boolean, isliving?: boolean }
  text_extra?: DouyinTextExtra[]
}

interface DouyinWorkDetailData extends DouyinDetailData {
  aweme_id: string
  share_url: string
  desc: string
  author: DouyinUser & { nickname: string }
  statistics: NonNullable<DouyinAweme['statistics']>
  video: {
    play_addr: DouyinVideoAddress & { uri: string }
    play_addr_h264?: DouyinVideoAddress | null
    bit_rate?: DouyinBitRate[] | null
  }
}

interface DouyinPushItem extends DouyinFilterPushItem {
  remark: string
  sec_uid: string
  create_time: number
  targets: PushTarget[]
  pushType?: DouyinPushType
  Detail_Data: DouyinDetailData
  avatar_img: string
  living: boolean
}

type WillBePushList = Record<string, DouyinPushItem>

interface DouyinListResponse {
  data?: {
    aweme_list?: DouyinAweme[]
    /** 未登录时抖音会在列表响应里带这个提示（Cookie 过期也能返回 success=true） */
    not_login_module?: { guide_login_tip_exist?: boolean }
  }
}

/** `skipDynamic` 读取的推送项字段：数据库过滤所需字段 + 直播标记与话题标签 */
export interface DouyinSkipCheckItem extends DouyinFilterPushItem {
  Detail_Data: DouyinFilterPushItem['Detail_Data'] & {
    liveStatus?: { liveStatus: 'open' | 'close', isChanged?: boolean, isliving?: boolean }
    text_extra?: DouyinTextExtra[]
  }
}

const DEFAULT_DOUYIN_PUSH_TYPES: DouyinPushType[] = ['post', 'live']
const DOUYIN_PUSH_TYPE_LABELS: Record<DouyinPushType, string> = {
  post: '作品列表',
  favorite: '喜欢列表',
  recommend: '推荐列表',
  live: '直播'
}

/** 逐个字面量比较，等价于旧实现的 VALID_DOUYIN_PUSH_TYPES.includes() */
const isDouyinPushType = (value: unknown): value is DouyinPushType =>
  value === 'post' || value === 'favorite' || value === 'recommend' || value === 'live'

/**
 * 把配置里的推送类型收敛成合法列表。
 *
 * 非数组、空数组、以及全部非法的情况都回退到默认值；返回的始终是新数组，
 * 调用方改动结果不会污染默认值。
 */
export const normalizePushTypes = (pushTypes: unknown): DouyinPushType[] => {
  if (!Array.isArray(pushTypes) || pushTypes.length === 0) return [...DEFAULT_DOUYIN_PUSH_TYPES]
  const result: DouyinPushType[] = []
  for (const type of pushTypes) {
    if (isDouyinPushType(type) && !result.includes(type)) result.push(type)
  }
  return result.length > 0 ? result : [...DEFAULT_DOUYIN_PUSH_TYPES]
}

/** 取背景音乐播放地址，优先直链，其次 extra 里的原曲地址 */
export const getDouyinMusicUrl = (music: DouyinMusic | undefined): string => resolveDouyinMusicUrl(music)

/** 取 Live 图的视频地址，优先 h264 */
export const getDouyinLiveVideoUrl = (imageItem: DouyinLiveImageItem | undefined): string => {
  const uri = imageItem?.video?.play_addr_h264?.uri || imageItem?.video?.play_addr?.uri
  return uri ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${uri}&ratio=1080p&line=0` : ''
}

export class DouYinpush extends Base {
  declare e: DouyinPushEvent | undefined

  /** 是否强制推送（忽略已推送记录） */
  force = false

  /** 本轮订阅取数结果：成功数、失败数与最近一次失败原因 */
  private fetchOutcome: { succeeded: number, failed: number, reason?: string } = { succeeded: 0, failed: 0 }

  /** 本轮定时任务开头解析到的 Cookie 是否已过期（过期时不再重复报「列表陈旧」） */
  private loginCookieExpired = false

  /** 本轮所有订阅作品里最新的发布时间（秒），用于判断列表是否整体陈旧 */
  private newestPostCreateTime = 0

  /** 本轮作品列表接口是否出现过未登录提示（guide_login_tip_exist） */
  private loginTipDetected = false

  /**
   * 构造函数
   * @param e 事件对象，定时任务触发时没有事件
   * @param force 是否强制推送
   */
  constructor (e?: DouyinPushEvent, force = false) {
    super(e)
    // 定时推送只在实际作品发送阶段统计失败；交互式解析仍由 Base 生成原有错误回复。
    this.suppressScheduledApiErrorCards = true
    // 这里原来直接拦掉 QQBot：`if (this.botadapter === 'QQBot') { reply('不支持QQBot'); return }`。
    // QQBot 开启全量消息后主动推送不再受限，所以这道拦截去掉。
    //
    // 顺带说明原来那段还有个坑：它是在构造函数里 `return`，对象照样被造出来，
    // 只是漏掉了 `this.force = force` —— 调用方拿到的是一个「看着正常但 force 恒为 false」
    // 的实例，然后继续往下跑。
    this.force = force
  }

  /**
   * 执行主要的操作流程
   */
  async action (): Promise<boolean | void> {
    if (activePushTask) {
      const elapsedSeconds = Math.round((Date.now() - activePushStartedAt) / 1000)
      logger.warn(`[Douyin Push] 上一轮任务仍在运行(${elapsedSeconds}秒)，跳过本轮调度`)
      return false
    }

    activePushStartedAt = Date.now()
    const task = this.runAction()
    activePushTask = task
    try {
      return await task
    } finally {
      if (activePushTask === task) {
        activePushTask = undefined
        activePushStartedAt = 0
      }
    }
  }

  async runAction (): Promise<boolean | void> {
    try {
      await this.syncConfigToDatabase()

      // 清理旧的作品缓存记录
      const deletedCount = await cleanOldDynamicCache('douyin', 1)
      if (deletedCount > 0) {
        logger.info(`已清理 ${deletedCount} 条过期的抖音作品缓存记录`)
      }

      await this.ensureConfigFields(Config.pushlist.douyin || [])

      // Cookie 到期时间检查：只提醒，不阻塞本轮推送
      this.checkScheduledLoginState()

      // 检查备注信息
      if (await this.checkremark()) {
        this.recordScheduledPushResult(emptyPushRunSummary())
        return true
      }

      const data = await this.getDynamicList(Config.pushlist.douyin || [])
      // 取数结果先记账：即使本轮没有可推作品，整轮取不到数据也要能告警。
      this.recordScheduledFetchResult()

      if (Object.keys(data).length === 0) {
        this.recordScheduledPushResult(emptyPushRunSummary())
        return true
      }

      const summary = this.force ? await this.forcepush(data) : await this.getdata(data)
      this.recordScheduledPushResult(summary)
      return true
    } catch (error) {
      this.recordScheduledPushResult(emptyPushRunSummary())
      logger.error(error)
      return false
    }
  }

  /** 只对定时任务记录实际发送失败，通知本身异步执行，不阻塞下一轮推送。 */
  private recordScheduledPushResult (summary: DouyinPushRunSummary): void {
    if (this.e) return
    const decision = scheduledPushFailureTracker.record(summary)
    if (decision.shouldNotify) {
      sendScheduledPushFailureWarning(decision, decision.consecutiveFailures)
    }
  }

  /**
   * 只对定时任务记录「整轮取数失败」，补上发送通道覆盖不到的那半段。
   *
   * 背景：2026-10 抖音 Argus 风控期间全部订阅在取数阶段就失败，没有任何作品
   * 进入发送阶段，`attempted` 恒为 0，发送失败告警永远不会触发，主人整整一周
   * 收不到任何私聊。这里按轮记录取数结果，连续 N 轮无一成功才提醒一次。
   */
  private recordScheduledFetchResult (): void {
    if (this.e) return
    const decision = scheduledFetchFailureTracker.record(this.fetchOutcome)
    if (decision.shouldNotify) {
      sendScheduledFetchFailureWarning(decision)
    }
  }

  /**
   * 定时轮次开头按 Cookie 里的 sid_guard 到期时间判断：
   * 到期前 N 天提醒一次、过期后再提醒一次（重新登录换了到期时间才会重新提醒）。
   * 没有启用的抖音订阅或没配 Cookie 时跳过。
   */
  private checkScheduledLoginState (): void {
    if (this.e) return
    const subscriptions = (Config.pushlist.douyin || []).filter(item => item.switch !== false)
    if (subscriptions.length === 0) return
    const cookie = Config.cookies?.douyin
    if (!cookie) return

    const state = readDouyinCookieState(cookie)
    this.loginCookieExpired = state.expired
    const decision = scheduledLoginAlertTracker.recordCookie(state)
    if (decision.shouldNotify && decision.kind) {
      sendDouyinLoginWarning(decision.kind, state.expiryAt, state.daysLeft)
    }
  }

  /**
   * 同步配置文件中的订阅信息到数据库
   */
  async syncConfigToDatabase (): Promise<void> {
    // 如果配置文件中没有抖音推送列表，直接返回
    if (!Config.pushlist.douyin || Config.pushlist.douyin.length === 0) {
      return
    }

    await douyinDB?.syncConfigSubscriptions(Config.pushlist.douyin)
  }

  /**
   * 补全新版推送字段，保持旧配置可直接运行。
   * @param {douyinPushItem[]} pushList 推送配置列表
   */
  async ensureConfigFields (pushList: DouyinPushConfigItem[]): Promise<void> {
    if (!pushList.length) return

    let hasChanges = false
    for (const item of pushList) {
      if (!item.sec_uid && item.short_id) {
        try {
          const searchResult = await this.amagi.getDouyinData('搜索数据', {
            query: item.short_id,
            type: 'user',
            typeMode: 'strict'
          }) as DouyinSearchResponse
          const users = this.getSearchUsers(searchResult)
          const matchedUser = users.find(userItem => {
            const user = userItem.user_info || userItem
            return [user.unique_id, user.short_id].filter(Boolean).includes(item.short_id)
          }) || users[0]
          const user = matchedUser?.user_info || matchedUser
          if (user?.sec_uid) {
            item.sec_uid = user.sec_uid
            item.remark ||= user.nickname
            hasChanges = true
            logger.info(`已为 ${item.remark || item.short_id} 补全 sec_uid: ${item.sec_uid}`)
          }
        } catch (error) {
          logger.warn(`自动补全 ${item.short_id} 的 sec_uid 失败: ${error}`)
        }
      }

      const pushTypes = normalizePushTypes(item.pushTypes)
      if (!Array.isArray(item.pushTypes) || item.pushTypes.join(',') !== pushTypes.join(',')) {
        item.pushTypes = pushTypes
        hasChanges = true
      }
      if (item.switch === undefined) {
        item.switch = true
        hasChanges = true
      }
    }

    if (hasChanges) Config.modify('pushlist', 'douyin', pushList)
  }

  /**
   * 兼容不同版本 amagi 的搜索结果结构。
   * @param {DouyinSearchResponse} searchResult 搜索结果
   * @returns {DouyinSearchUser[]}
   */
  getSearchUsers (searchResult: DouyinSearchResponse): DouyinSearchUser[] {
    if (!Array.isArray(searchResult.data) && Array.isArray(searchResult.data?.user_list)) return searchResult.data.user_list
    const userCard = Array.isArray(searchResult?.data)
      ? searchResult.data.find(item => item.card_unique_name === 'user')
      : null
    return userCard?.user_list || []
  }

  /**
   * 获取并处理抖音动态数据
   * @param {WillBePushList} data - 待推送的抖音动态数据列表
   * @returns {Promise<DouyinPushRunSummary>} - 返回本轮实际发送与失败统计
   */
  async getdata (data: WillBePushList): Promise<DouyinPushRunSummary> {
    const summary = emptyPushRunSummary()
    /** 本轮「卡片已送达、视频没跟上」的明细，轮末合并成一条私聊 */
    const missedVideos: DouyinVideoMissRecord[] = []
    try {
      // 检查数据是否为空，为空则表示本轮没有实际待发送任务
      if (Object.keys(data).length === 0) return summary

      // 遍历每个动态数据
      for (const awemeId in data) {
        let itemAttempted = false
        /**
         * 群级发送结果：同一群内任一 bot 成功即视为该群已送达。
         *
         * 配置里常出现「一个群绑多个 bot」的写法（如
         * `1053858006:1400606839,1053858006:3680634419`），只要其中一个 bot
         * 把卡片发进群，群友就已经看到了；另一个 bot 不在线不该算这条作品
         * 推送失败，否则会连续 3 轮误报「实际发送失败」给主人。
         */
        const groupOutcome = new Map<string, { ok: boolean, reason: string }>()
        const markGroupFailure = (groupId: string, reason: unknown): void => {
          // 该群已有成功记录就不再降级：内容已经到群了
          if (groupOutcome.get(groupId)?.ok) return
          if (!groupOutcome.has(groupId)) {
            groupOutcome.set(groupId, { ok: false, reason: summarizeFailure(reason) })
          }
        }
        const markGroupSuccess = (groupId: string): void => {
          groupOutcome.set(groupId, { ok: true, reason: '' })
        }

        try {
          const pushItem = data[awemeId]
          if (!pushItem) continue
          const pushType = pushItem.pushType || (pushItem.living ? 'live' : 'post')
          const actualAwemeId = awemeId.replace(/^(post|favorite|recommend|live)_/, '')
          // 记录开始处理动态的日志信息
          logger.mark(`
        ${logger.blue('开始处理并渲染抖音动态图片')}
        ${logger.blue('博主')}: ${logger.green(pushItem.remark)}${' '}
        ${logger.blue('推送类型')}: ${logger.magenta(DOUYIN_PUSH_TYPE_LABELS[pushType] || pushType)}
        ${logger.cyan('作品id')}：${logger.yellow(actualAwemeId)}
        ${logger.cyan('访问地址')}：${logger.green(pushType === 'live' ? 'https://live.douyin.com/' + (pushItem.Detail_Data?.room_data?.owner?.web_rid || '') : 'https://www.douyin.com/video/' + actualAwemeId)}`)

          // 获取当前动态项
          const Detail_Data = pushItem.Detail_Data
          // 检查是否跳过该动态
          const skip = await skipDynamic(pushItem)
          if (!skip && pushItem.targets.length > 0) {
            itemAttempted = true
            summary.attempted += 1
          }
          /**
         * @type {import('@kaguyajs/trss-yunzai-types').icqq.segment[]}
         */
          let img: Awaited<ReturnType<typeof Render>> = false
          let iddata: DouyinIdData = { is_mp4: true, type: 'one_work' }

          // 如果不跳过，获取抖音ID数据
          if (!skip) {
            iddata = await getDouyinID(Detail_Data?.share_url || 'https://live.douyin.com/' + Detail_Data?.room_data?.owner?.web_rid, false)
          }
          const workData = Detail_Data as DouyinWorkDetailData
          const workDetail = workData as Parameters<typeof isDouyinArticle>[0]
          const isArticle = isDouyinArticle(workDetail)
          const isVideo = isDouyinVideo(workDetail)
          const isImage = isDouyinImage(workDetail)
          if (!pushItem.living && iddata.type === 'one_work') iddata.is_mp4 = isVideo

          // 如果不跳过，处理动态内容
          if (!skip) {
          // 处理直播推送
            if (pushItem.living && 'room_data' in pushItem.Detail_Data && Detail_Data.live_data) {
              const liveResponse = Detail_Data.live_data.data
              const livePayload = liveResponse?.data
              let liveItem = Array.isArray(livePayload) ? livePayload[0] : livePayload?.data?.[0]
              const profile = Detail_Data.user_info.data.user
              // 开播初期抖音偶发只返回标题不给封面（实测崩铁前瞻节目直播推送），等 2 秒重拉一次
              if (!liveItem?.cover?.url_list?.[0]) {
                try {
                  await new Promise<void>(resolve => setTimeout(resolve, 2000))
                  const retryData = await getDouyinData('直播间信息数据', {
                    room_id: profile.room_id_str || '',
                    web_rid: Detail_Data.room_data?.owner?.web_rid || '',
                    typeMode: 'strict'
                  }) as DouyinLiveInfo
                  const retryPayload = retryData?.data?.data
                  const retryItem = Array.isArray(retryPayload) ? retryPayload[0] : retryPayload?.data?.[0]
                  if (retryItem?.cover?.url_list?.[0]) {
                    liveItem = retryItem
                    logger.info('[抖音推送] 直播封面缺失，已重拉直播间信息补上封面')
                  } else {
                    // 拿不到封面交给模板的占位块，卡片不再塌缩
                    logger.warn('[抖音推送] 直播封面仍缺失，卡片将使用占位块渲染')
                  }
                } catch (error) {
                  logger.warn(`[抖音推送] 直播封面缺失，重拉直播间信息失败: ${summarizeFailure(error)}`)
                }
              }
              const partitionTitle = liveResponse?.partition_road_map?.partition?.title ||
              (!Array.isArray(livePayload) ? livePayload?.partition_road_map?.partition?.title : undefined)
              // 处理直播推送
              img = await Render('douyin/live', buildDouyinLivePayload({
                anchor: profile,
                dynamicTYPE: '直播动态推送',
                liveItem,
                partitionTitle: partitionTitle || '',
                webRid: Detail_Data.room_data?.owner?.web_rid || liveItem?.owner?.web_rid || ''
              }))
            } else {
            // 处理普通作品推送
              const realUrl = Config.douyin?.push?.shareType === 'web' && await new Networks({
                url: workData.share_url,
                headers: {
                  ...douyinBaseHeaders,
                  Referer: 'https://www.douyin.com',
                  Cookie: ''
                }
              }).getLocation()
              const shareUrl = Config.douyin?.push?.shareType === 'web'
              // getLocation() 拿不到跳转地址时返回 false，而契约里 share_url 必填 string、
              // 模板又直接把它塞进二维码 `value={props.share_url}`，所以得退回作品页地址
                ? realUrl || workData.share_url
                : workData.video.play_addr.uri
                  ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${workData.video.play_addr.uri}&ratio=1080p&line=0`
                  : workData.share_url

              // 喜欢/推荐列表有专用卡片：通用卡只有一个作者区，装不下
              // 「甲喜欢了乙的作品」里的甲。source_user_info 就是甲（订阅者）。
              if (pushType === 'favorite' || pushType === 'recommend') {
                const listCardWork = {
                  author: workData.author,
                  coverUrl: getDouyinWorkCoverUrl(workDetail),
                  createTime: Common.convertTimestampToDateTime(pushItem.create_time / 1000),
                  desc: descToCardHtml(workData.desc),
                  remark: pushItem.remark,
                  shareUrl,
                  statistics: workData.statistics
                }
                const subscriber = Detail_Data.source_user_info?.data?.user
                img = pushType === 'favorite'
                  ? await Render('douyin/favorite-list', buildDouyinFavoritePayload({ ...listCardWork, liker: subscriber }))
                  : await Render('douyin/recommend-list', buildDouyinRecommendPayload({ ...listCardWork, recommender: subscriber }))
              } else {
                img = await Render('douyin/dynamic', {
                  image_url: getDouyinWorkCoverUrl(workDetail),
                  // 模板用 dangerouslySetInnerHTML 渲染，这里转义后把换行转成 <br>，
                  // 保留抖音原文的段落排版（实测不处理时整段挤成一行）
                  desc: descToCardHtml(this.desc(workData, workData.desc)),
                  dianzan: Common.count(workData.statistics.digg_count),
                  pinglun: Common.count(workData.statistics.comment_count),
                  share: Common.count(workData.statistics.share_count),
                  shouchang: Common.count(workData.statistics.collect_count),
                  create_time: Common.convertTimestampToDateTime(pushItem.create_time / 1000),
                  avater_url: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (workData.user_info.data.user.avatar_larger.uri || ''),
                  share_url: shareUrl,
                  username: workData.author.nickname,
                  // unique_id 和 short_id 都是可选字段，契约必填 string；
                  // 原来 unique_id 为 undefined（不是 ''）时直接把 undefined 传给模板
                  抖音号: (workData.user_info.data.user.unique_id || workData.user_info.data.user.short_id) || '无法获取',
                  粉丝: Common.count(workData.user_info.data.user.follower_count),
                  获赞: Common.count(workData.user_info.data.user.total_favorited),
                  关注: Common.count(workData.user_info.data.user.following_count),
                  dynamicTYPE: `抖音${DOUYIN_PUSH_TYPE_LABELS[pushType] || '作品'}推送`
                })
              }
            }
          }

          // Render 返回 false 或空数组表示本次渲染失败，保留未推送状态供下次重试。
          if (!skip && (!img || (Array.isArray(img) && img.length === 0))) {
            logger.warn(`[Douyin Push] 作品${actualAwemeId}渲染失败，不写入缓存，等待下一轮重试`)
            for (const target of pushItem.targets) markGroupFailure(target.groupId, '作品卡片渲染失败')
            continue
          }

          // 遍历目标群组，并发送消息
          for (const target of pushItem.targets) {
            const { groupId, botId } = target
            const group = Bot?.[botId]?.pickGroup(groupId)

            if (skip) {
              // 被过滤的作品视为已处理；不存在的目标不能写缓存，否则补回机器人后也不会再推送。
              if (!pushItem.living && group) {
                await douyinDB?.addAwemeCache(actualAwemeId, pushItem.sec_uid, groupId, pushType)
              }
              continue
            }

            if (!group) {
              logger.warn(`bot${botId}不存在或群${groupId}不存在`)
              if (!skip) markGroupFailure(groupId, `机器人${botId}不可用`)
              continue
            }

            let cardAccepted = false
            try {
              let status: unknown
              try {
                status = await Common.withTimeout(
                  () => group.sendMsg(img as never),
                  DOUYIN_CARD_SEND_TIMEOUT,
                  '抖音动态卡片 sendMsg'
                )
                if (isSendTimeoutError(status, true)) {
                  logger.warn(`[Douyin Push] 作品${actualAwemeId}卡片返回超时，大概率已送达，写入去重缓存后继续处理`)
                } else if (classifyMessageSendResult(status) === 'failed') {
                  throw new Error(`抖音动态卡片发送返回明确失败: ${actualAwemeId}`)
                } else if (classifyMessageSendResult(status) === 'uncertain') {
                  logger.warn(`[Douyin Push] 动态卡片未返回明确结果，按已提交处理: ${actualAwemeId}`)
                }
                cardAccepted = true
              } catch (sendError) {
                if (isSendTimeoutError(sendError, true)) {
                  logger.warn(`[Douyin Push] 作品${actualAwemeId}卡片发送超时，大概率已送达，写入去重缓存后继续处理`)
                  cardAccepted = true
                } else {
                  markGroupFailure(groupId, sendError)
                  throw sendError
                }
              }

              if (!cardAccepted) continue
              if (!pushItem.living) {
                // 卡片提交后立即去重，避免附加媒体处理卡住导致下一轮重复发送主卡片。
                await douyinDB?.addAwemeCache(actualAwemeId, pushItem.sec_uid, groupId, pushType)
              }
              // 卡片已提交，该群视为送达（同群其他 bot 失败不再计为本条作品失败）
              markGroupSuccess(groupId)

              // 如果是直播推送，更新直播状态
              if (pushItem.living && 'room_data' in pushItem.Detail_Data) {
                await douyinDB?.updateLiveStatus(pushItem.sec_uid, true)
              }

              // 是否一同解析该新作品？
              if (Config.douyin?.push?.parsedynamic) {
                // 如果新作品是视频
                if (isVideo && isParseDynamicTypeAllowed('video')) {
                  try {
                    // 列表接口可能不给bit_rate；复用解析路径的签名直链，避免getLongLink额外下载一遍。
                    const bitRates = workData.video.bit_rate ?? []
                    let downloadUrl = ''
                    if (Config.douyin.autoResolution && bitRates.length > 0) {
                      const videoObj = douyinProcessVideos(bitRates as never, Config.upload.filelimit || 100)
                      downloadUrl = pickDouyinPlayUrl(videoObj?.[0]?.play_addr)
                    } else {
                      downloadUrl = pickDouyinPlayUrl(bitRates[0]?.play_addr)
                    }
                    downloadUrl ||= pickDouyinPlayUrl(workData.video.play_addr_h264) ||
                      pickDouyinPlayUrl(workData.video.play_addr)
                    if (!downloadUrl) throw new Error('接口未返回可用的视频下载地址')

                    const videoSent = await downloadVideo(this.e as BaseEvent, {
                      video_url: downloadUrl,
                      title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${workData.desc}.mp4` },
                      headers: {
                        ...douyinBaseHeaders,
                        Referer: downloadUrl,
                        Cookie: ''
                      }
                    }, {
                      active: true,
                      activeOption: { uin: botId, group_id: groupId },
                      targetWaitTimeoutMs: 90_000
                    })
                    if (!videoSent) {
                      const reason = '机器人离线或发送结果未确认'
                      logger.warn(`[Douyin Push] 作品${actualAwemeId}的视频未确认发送成功，卡片已保留；请检查机器人连接与上传日志`)
                      missedVideos.push({ remark: pushItem.remark, awemeId: actualAwemeId, groupId, reason })
                    }
                  } catch (error) {
                    const reason = summarizeFailure(error)
                    logger.warn(`[Douyin Push] 作品${actualAwemeId}的视频未能发送，卡片已保留：${reason}`)
                    missedVideos.push({ remark: pushItem.remark, awemeId: actualAwemeId, groupId, reason })
                  }
                } else if (isImage && iddata.type === 'one_work' && isParseDynamicTypeAllowed('image')) { // 如果新作品是图集
                  /** @type {import ('@kaguyajs/trss-yunzai-types').icqq.segment[]} */
                  const imageres = []
                  const temp = []
                  let bgmContext: Parameters<typeof buildLivePhotoMessages>[0]['context']
                  let hasGeneratedLivePhoto = false
                  const mergeMode = Config.douyin.liveImageMergeMode || 'independent'
                  const musicUrl = getDouyinMusicUrl(workData.music)
                  const liveimgbgm = musicUrl
                    ? await downloadFile(musicUrl, {
                      title: `Douyin_tmp_A_${Date.now()}.mp3`,
                      headers: douyinBaseHeaders
                    })
                    : null
                  if (liveimgbgm?.filepath) temp.push(liveimgbgm)

                  try {
                    for (const [imageIndex, item] of (workData.images || []).entries()) {
                      if ((item.clip_type ?? 2) !== 2) {
                        const livePhoto = await buildLivePhotoMessages({
                          platform: 'douyin',
                          staticUrl: item.url_list?.[0] || item.url_list?.[2] || item.url_list?.[1],
                          liveVideoUrl: getDouyinLiveVideoUrl(item),
                          index: imageIndex,
                          headers: douyinBaseHeaders,
                          bgmPath: liveimgbgm?.filepath,
                          mergeMode,
                          context: bgmContext,
                          loopCount: item.clip_type === 4 ? 1 : 3
                        })
                        bgmContext = livePhoto.context || bgmContext
                        temp.push(...livePhoto.tempFiles)
                        hasGeneratedLivePhoto = hasGeneratedLivePhoto || livePhoto.generatedLivePhoto
                        if (livePhoto.messages.length > 0) {
                          imageres.push(...livePhoto.messages)
                          continue
                        }
                      }

                      const imageUrl = item.url_list?.[2] || item.url_list?.[1] || item.url_list?.[0]
                      const processedImageUrl = await processImageUrl(imageUrl as string, workData.desc || '抖音作品图片', imageIndex, douyinBaseHeaders)
                      imageres.push(segment.image(processedImageUrl))
                    }
                    if (hasGeneratedLivePhoto) imageres.push(await buildLivePhotoTipMessage())
                    if (!imageres.length) throw new Error(`作品${actualAwemeId}未生成可发送的图集`)
                    const forwardMsg = Version.BotName === 'Miao-Yunzai'
                      ? Bot?.makeForwardMsg(imageres.map(img => ({
                        user_id: 2854196310,
                        message: img
                      })) as never)
                      : common?.makeForwardMsg(Bot?.[botId], imageres, '作品图片')
                    if (forwardMsg) {
                      await Common.withTimeout(
                        () => group.sendMsg(forwardMsg as never),
                        DOUYIN_MEDIA_SEND_TIMEOUT,
                        '抖音图集 sendMsg'
                      )
                    }

                    // 图集BGM：实况图的BGM已混进生成的视频里，不重复发；
                    // 纯静态图集（如 /note/ 图文）在这里补一条语音。
                    // music.play_url 为空时 getDouyinMusicUrl 回退 extra.original_song_url，
                    // 实测官方曲库 BGM 走的就是这条路（audio/mp4，UploadRecord 会转码）。
                    if (!hasGeneratedLivePhoto && liveimgbgm?.filepath) {
                      try {
                        // 定时任务没有事件对象，UploadRecord 只读 e.bot，直接构造最小事件
                        const record = await UploadRecord(
                          { bot: Bot?.[botId] } as unknown as Parameters<typeof UploadRecord>[0],
                          liveimgbgm.filepath,
                          0,
                          !Config.douyin.sendHDrecord
                        )
                        await Common.withTimeout(
                          () => group.sendMsg(record as never),
                          DOUYIN_MEDIA_SEND_TIMEOUT,
                          '抖音BGM sendMsg'
                        )
                      } catch (error) {
                        // BGM 是附加内容，失败只告警，不影响图集与视频主链路
                        logger.warn(`[Douyin Push] 作品${actualAwemeId}的BGM发送失败: ${summarizeFailure(error)}`)
                      }
                    }
                  } finally {
                    for (const item of temp) await Common.removeFile(item.filepath, true)
                  }
                } else if (isArticle && isParseDynamicTypeAllowed('article')) {
                  logger.debug(`[抖音推送] 文章作品 ${workData.aweme_id || actualAwemeId} 已发送动态卡片，跳过二次媒体解析`)
                }
              }
            } catch (error) {
              if (cardAccepted && isSendTimeoutError(error)) {
                logger.warn(`[Douyin Push] 作品${actualAwemeId}的附加媒体发送超时，卡片已去重，不再重复推送`)
              } else if (cardAccepted) {
                logger.error(`[Douyin Push] 发送${actualAwemeId}的附加内容失败:`, error)
              } else {
                markGroupFailure(groupId, error)
                logger.error(`[Douyin Push] 发送${actualAwemeId}失败，未写入缓存:`, error)
              }
            }
          }
        } catch (error) {
          if (itemAttempted) {
            // pushItem 声明在 try 里，catch 取不到，用原始 data 兜底
            for (const target of data[awemeId]?.targets || []) markGroupFailure(target.groupId, error)
          }
          logger.error(`[Douyin Push] 动态 ${awemeId} 处理失败，未写入缓存，等待下轮重试:`, error)
          continue
        } finally {
          if (itemAttempted) {
            // 只有「该群所有 bot 都没发出去」的群才算这条作品失败
            const failedGroups = [...groupOutcome.entries()].filter(([, outcome]) => !outcome.ok)
            if (failedGroups.length > 0) {
              summary.failed += 1
              const displayId = awemeId.replace(/^(post|favorite|recommend|live)_/, '')
              const isLive = (data[awemeId]?.pushType || 'post') === 'live'
              const link = isLive
                ? `https://live.douyin.com/${data[awemeId]?.Detail_Data?.room_data?.owner?.web_rid || displayId}`
                : `https://www.douyin.com/video/${displayId}`
              const detail = failedGroups.slice(0, 3)
                .map(([groupId, outcome]) => `群${groupId}（${outcome.reason}）`)
                .join('；')
              const more = failedGroups.length > 3 ? ` 等共${failedGroups.length}个群` : ''
              summary.reasons.push(`${data[awemeId]?.remark || '未知博主'} 作品 ${link}：${detail}${more}`)
            }
          }
        }
      }
    } catch (e) {
      logger.error('获取抖音动态列表失败', e)
      return summary
    } finally {
      // 中途异常退出时也把已发生的漏发补出去；fire-and-forget，不阻塞返回。
      if (missedVideos.length > 0) sendVideoMissedWarning(missedVideos)
    }
    return summary
  }

  /**
   * 根据配置文件获取用户当天的作品列表。
   * @param {douyinPushItem[]} userList - 抖音推送项列表
   * @returns {Promise<WillBePushList>} 将要推送的列表
   */
  async getDynamicList (userList: DouyinPushConfigItem[]): Promise<WillBePushList> {
    const willbepushlist: WillBePushList = {} // 初始化将要推送的列表对象
    // 每轮重置取数计数：runAction 在本方法返回后读取它决定是否告警
    this.fetchOutcome = { succeeded: 0, failed: 0 }
    this.newestPostCreateTime = 0
    this.loginTipDetected = false

    try {
      /** 过滤掉不启用的订阅项 */
      const filteredUserList = userList.filter(item => item.switch !== false)
      for (const item of filteredUserList) {
        try {
          const sec_uid = item.sec_uid
          if (!sec_uid) {
            logger.warn(`用户 ${item.remark || item.short_id || '未知'} 缺少 sec_uid，跳过抖音推送`)
            continue
          }

          const pushTypes = normalizePushTypes(item.pushTypes)
          logger.debug(`开始获取用户：${item.remark}（${sec_uid}）的抖音内容，推送类型：${pushTypes.join(', ')}`)
          // 定时任务没有事件对象，接口错误卡片需要从当前订阅取得目标群和机器人。
          this.pushContext = { groupWithBot: item.group_id }
          const userinfo = await this.amagi.getDouyinData('用户主页数据', { sec_uid, typeMode: 'strict' }) as DouyinProfileResponse
          // 取到主页数据即视为该订阅本轮可用；只要有一个成功就不告警。
          this.fetchOutcome.succeeded += 1

          const targets = item.group_id.map(groupWithBot => {
            const [groupId = '', botId = ''] = groupWithBot.split(':')
            return { groupId, botId }
          }).filter(target => target.groupId && target.botId)

          // 如果没有订阅群组，跳过该用户
          if (targets.length === 0) continue

          // 账号注销后主页接口照样有响应，但作品/直播列表恒空，再往下走等于每轮推送都白打一遍
          // 接口、白吃一次风控额度。上游在这里就 continue，本仓库原来没拦。
          if (userinfo.data.user.special_state_info?.special_state === 1 && userinfo.data.user.user_deleted === true) {
            logger.warn(`${item.remark}（${sec_uid}）${userinfo.data.user.special_state_info.title || '账号已注销'}，跳过推送`)
            continue
          }

          for (const pushType of pushTypes) {
            if (pushType === 'live') {
              const liveItem = await this.buildLivePushItem(sec_uid, userinfo, item, targets)
              if (liveItem) willbepushlist[`live_${sec_uid}`] = liveItem
              continue
            }

            const contentList = await this.fetchContentList(pushType, sec_uid, item)
            if (pushType === 'post') {
              for (const aweme of contentList) {
                const createTime = Number(aweme.create_time || 0)
                if (createTime > this.newestPostCreateTime) this.newestPostCreateTime = createTime
              }
            }
            // 冷启动判定必须在遍历作品之前一次性快照。
            // hasHistory 查的是 AwemeCaches，而 getValidTargets 给「新订阅群跳过的旧作品」
            // 写的已读标记也落在同一张表里：边遍历边现查的话，第 2 条作品写完标记后，
            // 第 3 条起 hasHistory 就变成 true，整个新订阅的历史作品会被当成老订阅全量推一遍。
            const historySnapshot = pushType === 'post'
              ? undefined
              : await this.snapshotPushHistory(sec_uid, targets, pushType)
            for (const [index, aweme] of contentList.entries()) {
              logger.debug(`开始处理${DOUYIN_PUSH_TYPE_LABELS[pushType]}作品：${aweme.aweme_id}`)
              const validTargets = await this.getValidTargets(aweme, sec_uid, targets, pushType, index, historySnapshot)
              if (validTargets.length === 0) continue

              const authorUserinfo = pushType === 'post' ? userinfo : await this.getAuthorUserInfo(aweme, userinfo)
              willbepushlist[`${pushType}_${aweme.aweme_id}`] = {
                remark: item?.remark || aweme.author?.nickname || sec_uid,
                sec_uid,
                create_time: aweme.create_time * 1000,
                targets: validTargets,
                pushType,
                Detail_Data: {
                  ...aweme,
                  user_info: authorUserinfo,
                  source_user_info: userinfo
                },
                avatar_img: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (authorUserinfo.data.user.avatar_larger?.uri || ''),
                living: false
              }
            }
          }
        } catch (error) {
          // 单个博主失败不再中断整轮推送，理由同 bilibili/push.ts 里那处：
          // Base.ts 的 amagi 代理在接口返回非零 code 时会 throw，try 原来在循环外面，
          // 第一个接口失败的博主就会把 for 整个终止，后面所有订阅当轮都不推。
          this.fetchOutcome.failed += 1
          this.fetchOutcome.reason = summarizeFailure(error)
          logger.warn(
            `[抖音推送] 用户 ${item.remark || item.short_id || item.sec_uid || '未知'}本轮跳过：${error instanceof Error ? error.message : String(error)}`
          )
          continue
        } finally {
          // 循环有多个 continue，必须清理，避免下一个订阅沿用上一项的目标上下文。
          this.pushContext = undefined
        }
      }
    } catch (error) {
      logger.error('获取抖音用户主页作品列表失败:', error)
    }

    this.recordScheduledLoginSignals()

    return willbepushlist
  }

  /**
   * 本轮取数结束后的登录态信号：接口未登录提示 + 列表整体陈旧。
   * 两者都不抛错（接口照样 success=true 并返回旧作品），所以单独提醒。
   */
  private recordScheduledLoginSignals (): void {
    if (this.e) return
    if (scheduledLoginAlertTracker.recordNotLoggedIn(this.loginTipDetected, this.loginCookieExpired)) {
      sendDouyinLoginWarning('not-logged-in', null, null)
    }
    // Cookie 已过期时由到期提醒负责，不再重复报「列表陈旧」
    if (this.loginCookieExpired) return
    const decision = scheduledWorkFreshnessTracker.record(this.newestPostCreateTime)
    if (decision.shouldNotify) {
      sendDouyinLoginWarning('stale', this.newestPostCreateTime * 1000, decision.staleDays)
    }
  }

  /**
   * 获取指定推送类型的作品列表。
   * @param {'post'|'favorite'|'recommend'|'live'} pushType 推送类型
   * @param {string} sec_uid 用户sec_uid
   * @param {douyinPushItem} item 推送配置
   * @returns {Promise<DouyinAweme[]>}
   */
  async fetchContentList (
    pushType: Exclude<DouyinPushType, 'live'>,
    sec_uid: string,
    item: DouyinPushConfigItem
  ): Promise<DouyinAweme[]> {
    const method = pushType === 'post'
      ? '用户主页视频列表数据'
      : pushType === 'favorite'
        ? 'fetchUserFavoriteList'
        : 'fetchUserRecommendList'
    const result = await getDouyinData(method, {
      sec_uid,
      number: 15,
      typeMode: 'strict'
    }) as DouyinListResponse

    // Cookie 过期时接口仍返回 success=true + 旧作品，只有这个标记能看出未登录
    if (result?.data?.not_login_module?.guide_login_tip_exist === true) this.loginTipDetected = true

    const awemeList = result?.data?.aweme_list || []
    if (awemeList.length === 0 && pushType !== 'post') {
      logger.warn(`${item.remark || item.short_id || sec_uid} 的${DOUYIN_PUSH_TYPE_LABELS[pushType]}为空，可能未公开`)
    }
    return awemeList
  }

  /**
   * 在遍历作品列表之前，快照每个目标群的「是否老订阅」。
   *
   * 必须一次性取完：{@link getValidTargets} 会给新订阅群跳过的旧作品写已读标记，
   * 而 `hasHistory` 读的是同一张 AwemeCaches 表，边遍历边查会被自己刚写的标记污染。
   *
   * @param sec_uid 用户sec_uid
   * @param targets 推送目标
   * @param pushType 推送类型
   * @returns groupId → 是否已有推送历史
   */
  async snapshotPushHistory (
    sec_uid: string,
    targets: PushTarget[],
    pushType: Exclude<DouyinPushType, 'live'>
  ): Promise<Map<string, boolean>> {
    const snapshot = new Map<string, boolean>()
    for (const target of targets) {
      snapshot.set(target.groupId, Boolean(await douyinDB?.hasHistory(sec_uid, target.groupId, pushType)))
    }
    return snapshot
  }

  /**
   * 过滤指定作品需要推送的群组。
   * @param {DouyinAweme} aweme 作品数据
   * @param {string} sec_uid 用户sec_uid
   * @param {Array<{groupId: string, botId: string}>} targets 推送目标
   * @param {'post'|'favorite'|'recommend'|'live'} pushType 推送类型
   * @param {number} index 列表序号
   * @param {Map<string, boolean>} [historySnapshot] 遍历列表前取好的订阅历史快照
   * @returns {Promise<Array<{groupId: string, botId: string}>>}
   */
  async getValidTargets (
    aweme: DouyinAweme,
    sec_uid: string,
    targets: PushTarget[],
    pushType: Exclude<DouyinPushType, 'live'>,
    index: number,
    historySnapshot?: Map<string, boolean>
  ): Promise<PushTarget[]> {
    const validTargets: PushTarget[] = []
    const now = Date.now()
    const createTime = Number(aweme.create_time || 0) * 1000
    const timeDifference = now - createTime
    const isTop = aweme.is_top === 1

    if (pushType === 'post') {
      const inOneDay = timeDifference < 86400000
      logger.debug(`
        前期获取该作品基本信息：
        推送类型：${DOUYIN_PUSH_TYPE_LABELS[pushType]}
        作者：${aweme.author?.nickname || '未知'}
        作品ID：${aweme.aweme_id}
        发布时间：${Common.convertTimestampToDateTime(aweme.create_time)}
        是否置顶：${isTop}
        是否在一天内：${inOneDay ? logger.green('true') : logger.red('false')}
        `)
      if (!inOneDay) return validTargets
    }

    for (const target of targets) {
      const isPushed = await douyinDB?.isAwemePushed(aweme.aweme_id, sec_uid, target.groupId, pushType)
      if (isPushed) continue

      if (pushType === 'post' || this.force) {
        validTargets.push(target)
        continue
      }

      // 冷启动判定读快照而不是现查：hasHistory 与 addAwemeCache 共用 AwemeCaches，
      // 现查会把本轮刚写下的「跳过旧作品」标记误当成历史记录。
      // 没传快照时（单测直调等）才退回现查，行为与加快照前一致。
      const hasHistory = historySnapshot?.has(target.groupId)
        ? historySnapshot.get(target.groupId)
        : await douyinDB?.hasHistory(sec_uid, target.groupId, pushType)
      if (hasHistory || index === 0) {
        validTargets.push(target)
      } else {
        await douyinDB?.addAwemeCache(aweme.aweme_id, sec_uid, target.groupId, pushType)
        logger.debug(`新订阅群组 ${target.groupId} 跳过旧${DOUYIN_PUSH_TYPE_LABELS[pushType]}作品 ${aweme.aweme_id} 并标记为已读`)
      }
    }

    return validTargets
  }

  /**
   * 获取作品作者主页数据。失败时回退订阅者主页数据，保证渲染不中断。
   * @param {DouyinAweme} aweme 作品数据
   * @param {ApiResponse<DyUserInfo>} fallbackUserInfo 回退用户数据
   * @returns {Promise<ApiResponse<DyUserInfo>>}
   */
  async getAuthorUserInfo (
    aweme: DouyinAweme,
    fallbackUserInfo: DouyinProfileResponse
  ): Promise<DouyinProfileResponse> {
    try {
      const authorSecUid = aweme.author?.sec_uid
      if (!authorSecUid) return fallbackUserInfo
      return await this.amagi.getDouyinData('用户主页数据', { sec_uid: authorSecUid, typeMode: 'strict' }) as DouyinProfileResponse
    } catch (error) {
      logger.warn(`获取作品作者用户信息失败: ${error}`)
      return fallbackUserInfo
    }
  }

  /**
   * 构建直播推送项。
   * @param {string} sec_uid 用户sec_uid
   * @param {ApiResponse<DyUserInfo>} userinfo 用户主页数据
   * @param {douyinPushItem} item 推送配置
   * @param {Array<{groupId: string, botId: string}>} targets 推送目标
   * @returns {Promise<DouyinPushItem|null>}
   */
  async buildLivePushItem (
    sec_uid: string,
    userinfo: DouyinProfileResponse,
    item: DouyinPushConfigItem,
    targets: PushTarget[]
  ): Promise<DouyinPushItem | null> {
    const liveStatus = await douyinDB?.getLiveStatus(sec_uid)

    if (userinfo.data.user.live_status === 1) {
      if (!userinfo.data.user.room_data) {
        logger.warn(`用户 ${item.remark || sec_uid} 正在直播，但未获取到直播间信息`)
        return null
      }

      const roomData = JSON.parse(userinfo.data.user.room_data) as DouyinRoomData
      const liveInfo = await getDouyinData('直播间信息数据', {
        room_id: userinfo.data.user.room_id_str || '',
        web_rid: roomData.owner?.web_rid || '',
        typeMode: 'strict'
      }) as DouyinLiveInfo

      if (!liveStatus?.living) {
        return {
          remark: item.remark || sec_uid,
          sec_uid,
          create_time: Date.now(),
          targets,
          pushType: 'live',
          Detail_Data: {
            user_info: userinfo,
            room_data: roomData,
            live_data: liveInfo,
            liveStatus: {
              liveStatus: 'open',
              isChanged: true,
              isliving: true
            }
          },
          avatar_img: 'https://p3-pc.douyinpic.com/aweme/1080x1080/' + (userinfo.data.user.avatar_larger.uri || ''),
          living: true
        }
      }
    } else if (liveStatus?.living) {
      await douyinDB?.updateLiveStatus(sec_uid, false)
      logger.info(`用户 ${item.remark || sec_uid} 已关播，更新直播状态`)
    }

    return null
  }

  /**
   * 检查作品是否已经推送过
   * @async
   * @function checkIfAlreadyPushed
   * @param {string} aweme_id - 作品ID
   * @param {string} sec_uid - 用户sec_uid
   * @param {string[]} groupIds - 群组ID列表
   * @param {'post'|'favorite'|'recommend'|'live'} [pushType='post'] - 推送类型
   * @returns {Promise<boolean>} 是否已经推送过
   */
  async checkIfAlreadyPushed (
    aweme_id: string,
    sec_uid: string,
    groupIds: string[],
    pushType: DouyinPushType = 'post'
  ): Promise<boolean> {
    for (const groupId of groupIds) {
      const isPushed = await douyinDB?.isAwemePushed(aweme_id, sec_uid, groupId, pushType)
      if (!isPushed) {
        return false
      }
    }
    return true
  }

  /**
   * 设置或更新特定 sec_uid 的群组信息。
   * @param {DySearchInfo} data 抖音的搜索结果数据。需要接口返回的原始数据
   * @returns {Promise<void>} 操作成功或失败的消息字符串。
   */
  async setting (data: DouyinSearchResponse): Promise<void> {
    const event = this.e as DouyinPushEvent & {
      group_id: string | number
      self_id: string | number
      reply: NonNullable<BaseEvent['reply']>
    }
    const config = Config.pushlist // 读取配置文件
    const groupId = String(event.group_id)
    const botId = String(event.self_id)
    // 使用数组find方法快速定位用户信息卡片，避免循环遍历导致的性能问题
    const userCard = Array.isArray(data.data)
      ? data.data.find(item => item.card_unique_name === 'user')
      : undefined
    if (!userCard) {
      throw new Error('未找到用户信息')
    }
    const sec_uid = userCard.user_list?.[0]?.user_info?.sec_uid
    if (!sec_uid) {
      throw new Error('无法获取用户sec_uid')
    }

    // 顺序获取用户数据和检查订阅状态
    const UserInfoData = await this.amagi.getDouyinData('用户主页数据', { sec_uid, typeMode: 'strict' }) as DouyinProfileResponse
    const isSubscribed = await douyinDB?.isSubscribed(sec_uid, groupId)

    if (!UserInfoData?.data?.user) {
      throw new Error('获取用户信息失败')
    }

    // 处理抖音号：优先使用unique_id，如果为空则使用short_id
    const user_shortid = UserInfoData.data.user.unique_id || UserInfoData.data.user.short_id
    if (!user_shortid) {
      throw new Error('无法获取用户抖音号')
    }

    // 初始化 douyin 数组：确保配置中存在douyin数组
    config.douyin = config.douyin || []

    // 查找用户配置：检查是否已存在该用户的订阅配置
    const existingItem = config.douyin.find((item) => item.sec_uid === sec_uid)

    if (existingItem) {
      // 使用findIndex快速定位群组配置，提高查找效率
      const groupIndex = existingItem.group_id.findIndex(item => {
        const existingGroupId = item?.split(':')[0]
        return existingGroupId === String(groupId)
      })

      if (groupIndex >= 0) {
        // 删除订阅：移除群组配置并更新数据库
        existingItem.group_id.splice(groupIndex, 1)

        // 顺序执行数据库操作和消息发送
        if (isSubscribed) {
          await douyinDB?.unsubscribeDouyinUser(groupId, sec_uid)
        }
        await event.reply(`群：${event.group_name}(${groupId})\n删除成功！${UserInfoData.data.user.nickname}\n抖音号：${user_shortid}`)

        // 清理空配置：如果用户没有群组订阅了，删除整个用户配置
        if (existingItem.group_id.length === 0) {
          const index = config.douyin.indexOf(existingItem)
          config.douyin.splice(index, 1)
        }
      } else {
        // 添加订阅：向现有用户配置添加新群组
        existingItem.group_id.push(`${groupId}:${botId}`)
        existingItem.pushTypes = normalizePushTypes(existingItem.pushTypes)

        // 顺序执行数据库操作和消息发送
        if (!isSubscribed) {
          await douyinDB?.subscribeDouyinUser(groupId, botId, sec_uid, user_shortid, UserInfoData.data.user.nickname)
        }
        await event.reply(`群：${event.group_name}(${groupId})\n添加成功！${UserInfoData.data.user.nickname}\n抖音号：${user_shortid}`)

        // 检查推送状态：如果推送未开启，发送提示消息
        if (Config.douyin.push && Config.douyin.push.switch === false) {
          await event.reply('请发送「#kkk设置抖音推送开启」以进行推送')
        }
      }
    } else {
      // 新增用户：创建新的用户订阅配置
      config.douyin.push({
        switch: true,
        sec_uid,
        group_id: [`${groupId}:${botId}`],
        remark: UserInfoData.data.user.nickname,
        short_id: user_shortid,
        pushTypes: [...DEFAULT_DOUYIN_PUSH_TYPES]
      })

      // 顺序执行数据库操作和消息发送
      if (!isSubscribed) {
        await douyinDB?.subscribeDouyinUser(groupId, botId, sec_uid, user_shortid, UserInfoData.data.user.nickname)
      }
      await event.reply(`群：${event.group_name}(${groupId})\n添加成功！${UserInfoData.data.user.nickname}\n抖音号：${user_shortid}`)

      // 检查推送状态：如果推送未开启，发送提示消息
      if (Config.douyin.push && Config.douyin.push.switch === false) {
        await event.reply('请发送「#kkk设置抖音推送开启」以进行推送')
      }
    }

    // 顺序执行配置保存和界面渲染
    if (config.douyin) {
      Config.modify('pushlist', 'douyin', config.douyin)
    }
    await this.renderPushList()
  }

  /** 渲染推送列表图片 */
  async renderPushList (): Promise<void> {
    const event = this.e as DouyinPushEvent & {
      group_id: string | number
      reply: NonNullable<BaseEvent['reply']>
    }
    await this.syncConfigToDatabase()
    const groupId = String(event.group_id)

    // 获取当前群组的所有订阅
    const subscriptions = await douyinDB?.getGroupSubscriptions(groupId)

    if (!subscriptions || subscriptions.length === 0) {
      await event.reply(`当前群：${event.group_name}(${groupId})\n没有设置任何抖音博主推送！\n可使用「#设置抖音推送 + 抖音号」进行设置`)
      return
    }

    /** @type {Record<string, string>[]} */
    const renderOpt = []

    for (const subscription of subscriptions) {
      const sec_uid = subscription.sec_uid
      const userInfo = await this.amagi.getDouyinData('用户主页数据', { sec_uid, typeMode: 'strict' }) as DouyinProfileResponse
      const configItem = Config.pushlist.douyin?.find(item => item.sec_uid === sec_uid)

      renderOpt.push({
        avatar_img: userInfo.data.user.avatar_larger.url_list?.[0] || '',
        username: userInfo.data.user.nickname,
        // unique_id 和 short_id 都是可选字段，契约必填 string
        short_id: (userInfo.data.user.unique_id || userInfo.data.user.short_id) || '无法获取',
        fans: Common.count(userInfo.data.user.follower_count),
        total_favorited: Common.count(userInfo.data.user.total_favorited),
        following_count: Common.count(userInfo.data.user.following_count),
        // 原来漏了这个字段，卡片右上角那颗 ON/OFF 灯永远是 OFF
        switch: configItem?.switch !== false,
        // 契约要的是原始类型键数组：模板里是 `props.pushTypes?.includes('post')` 这样按
        // pushTypeConfig 的键匹配。原来传的是 '作品列表 / 直播' 这种拼好的中文串，
        // includes 永远匹配不上，四个推送类型的图标全是灰的
        pushTypes: normalizePushTypes(configItem?.pushTypes)
      })
    }
    const img = await Render('douyin/userlist', {
      groupInfo: buildPushListGroupInfo(event),
      renderOpt
    })
    await event.reply(img)
  }

  /**
   * 强制推送
   * @param {WillBePushList} data 处理完成的推送列表
   */
  async forcepush (data: WillBePushList): Promise<DouyinPushRunSummary> {
    const event = this.e as DouyinPushEvent
    const currentGroupId = String(event.group_id || event.groupId || '')
    const currentBotId = String(event.self_id || event.selfId || '')

    // 如果不是全部强制推送，需要过滤数据
    if (!event.msg?.includes('全部')) {
      // 获取当前群组订阅的所有抖音用户
      const subscriptions = await douyinDB?.getGroupSubscriptions(currentGroupId)
      const subscribedUids = subscriptions?.map(sub => sub.sec_uid) || []

      // 创建一个新的推送列表，只包含当前群组订阅的用户的作品
      const filteredData: WillBePushList = {}

      for (const awemeId in data) {
        // 检查该作品的用户是否被当前群组订阅
        const pushItem = data[awemeId]
        if (pushItem && subscribedUids.includes(pushItem.sec_uid)) {
          // 复制该作品到过滤后的列表，并将目标设置为当前群组
          filteredData[awemeId] = {
            ...pushItem,
            targets: [{
              groupId: currentGroupId,
              botId: currentBotId
            }]
          }
        }
      }

      // 使用过滤后的数据进行推送
      return await this.getdata(filteredData)
    } else {
      // 全部强制推送，保持原有逻辑
      return await this.getdata(data)
    }
  }

  /**
   * 检查并更新备注信息
   */
  async checkremark (): Promise<boolean> {
    // 读取配置文件内容
    /** @type {import('../../utils/Config.js').PushlistConfig} */
    const config = Config.pushlist
    /** @type {{ sec_uid: string }[]} */
    const updateList = []

    if (!Config.pushlist?.douyin || Config.pushlist.douyin.length === 0) return true

    // 遍历配置文件中的用户列表，收集需要更新备注信息的用户
    for (const i of Config.pushlist.douyin) {
      const remark = i.remark
      const sec_uid = i.sec_uid

      if (remark === undefined || remark === '') {
        updateList.push({ sec_uid })
      }
    }

    // 如果有需要更新备注的用户，则逐个获取备注信息并更新到配置文件中
    if (updateList.length > 0) {
      for (const i of updateList) {
        // 从外部数据源获取用户备注信息
        const userinfo = await this.amagi.getDouyinData('用户主页数据', { sec_uid: i.sec_uid, typeMode: 'strict' }) as DouyinProfileResponse
        const remark = userinfo.data.user.nickname

        // 在配置文件中找到对应的用户，并更新其备注信息
        const matchingItemIndex = config.douyin?.findIndex((item) => item.sec_uid === i.sec_uid) || 0
        if (matchingItemIndex !== -1 && config.douyin && config.douyin[matchingItemIndex]) {
          config.douyin[matchingItemIndex].remark = remark
        }
      }

      // 将更新后的配置文件内容写回文件
      Config.modify('pushlist', 'douyin', config.douyin)
    }

    return false
  }

  /**
   * 处理作品描述
   * @param {DouyinDetailData} Detail_Data - 作品详细数据
   * @param {string} desc - 作品描述文本
   * @returns {string} 处理后的描述文本
   */
  desc (_Detail_Data: DouyinDetailData, desc: string): string {
    if (desc === '') {
      return '该作品没有描述'
    }
    return desc
  }
}

/**
 * 判断标题是否有屏蔽词或屏蔽标签
 * @param PushItem 推送项
 * @returns 是否应该跳过推送
 */
export const skipDynamic = async (PushItem: DouyinSkipCheckItem): Promise<boolean> => {
  // 如果是直播动态，不跳过
  if ('liveStatus' in PushItem.Detail_Data) {
    return false
  }

  const tags: string[] = []

  // 提取标签
  if (PushItem.Detail_Data.text_extra) {
    for (const item of PushItem.Detail_Data.text_extra) {
      if (item.hashtag_name) {
        tags.push(item.hashtag_name)
      }
    }
  }

  logger.debug(`检查作品是否需要过滤：${PushItem.Detail_Data.share_url}`)
  // 数据库未就绪时旧实现返回 undefined 并断言成 boolean，调用方只判真假，这里补 false 与之等价
  const shouldFilter = await douyinDB?.shouldFilter(PushItem, tags)
  return shouldFilter ?? false
}
