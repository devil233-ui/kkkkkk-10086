import { createRequire } from 'node:module'
import type { AmagiError, Credential, Qrcode, WatchHandlers } from '@ikenxuan/amagi'
import Config from '@/module/utils/Config'
import { Render } from '@/module/utils/index'
import { readBilibiliCookieState } from './loginState.js'

/** 登录流程使用的事件对象，与 douyin/login.ts 的 DouyinLoginEvent 保持一致 */
export interface BilibiliLoginEvent {
  reply: (message: unknown, quote?: boolean) => Promise<unknown>
  bot?: {
    recallMsg?: (event: unknown, id: unknown) => Promise<unknown>
  }
}

interface BilibiliQrcodeSession {
  watch: (options?: WatchHandlers) => Promise<
    | { ok: true; credential: Credential }
    | { ok: false; error: AmagiError }
  >
}

interface AmagiBilibiliLoginModule {
  createClient: (options: Record<string, unknown>) => {
    bilibili: {
      login: { qrcode: () => BilibiliQrcodeSession }
      refreshCredential: (
        input: { cookie: string, refreshToken: string },
        perCall?: Record<string, unknown>
      ) => Promise<
        | { ok: true, credential: { cookie: string, refreshToken: string } }
        | { ok: false, error: AmagiError }
      >
    }
  }
}

/** amagi 客户端统一的请求配置：超时与代理 */
const buildAmagiRequestConfig = (): Record<string, unknown> => {
  const proxy = Config.request?.proxy
  return {
    timeout: Config.request?.timeout || 15000,
    proxy: proxy?.switch
      ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
      : false
  }
}

/**
 * 建一个 amagi v7 客户端（与 karin-plugin-kkk 的用法一致）。
 *
 * amagi 的 package exports 在 Vite 下解析失败，沿用 Base.ts 的 CommonJS 兜底。
 */
const createAmagiClient = () => {
  const require = createRequire(import.meta.url)
  const amagi = require('@ikenxuan/amagi') as AmagiBilibiliLoginModule
  return amagi.createClient({
    cookies: { bilibili: '' },
    debug: false,
    request: buildAmagiRequestConfig()
  })
}

/**
 * 建一个 amagi v7 扫码登录会话（与 karin-plugin-kkk 的用法一致）。
 *
 * 二维码轮询、状态归一、退避和超时都在会话里完成，本文件只负责出图、发消息、落库。
 */
const createQrcodeSession = (): BilibiliQrcodeSession => createAmagiClient().bilibili.login.qrcode()

/**
 * 登录过程中发出的消息统一登记，结束时一起撤回，避免二维码留在群里
 * @param e - 消息事件
 * @returns 带 send / recall / recallAll 的登记器
 */
const createMessageTracker = (e: BilibiliLoginEvent) => {
  const messageIds: unknown[] = []

  const recall = async (id: unknown): Promise<void> => {
    try {
      await e.bot?.recallMsg?.(e, id)
    } catch (error) {
      logger.debug(`[B站登录] 撤回消息失败: ${String(error)}`)
    }
    const index = messageIds.indexOf(id)
    if (index > -1) messageIds.splice(index, 1)
  }

  return {
    /**
     * 发送并登记一条消息
     * @returns 这条消息的 id
     */
    async send (message: unknown): Promise<unknown> {
      const sent = await e.reply(message, true)
      const id = typeof sent === 'object' && sent !== null ? (sent as { message_id?: unknown }).message_id : undefined
      if (id !== undefined) messageIds.push(id)
      return id
    },
    recall,
    /** 撤回目前登记的全部消息 */
    async recallAll (): Promise<void> {
      await Promise.all(messageIds.splice(0, messageIds.length).map(recall))
    }
  }
}

/**
 * 渲染并发送登录二维码
 * @returns 二维码消息的 id，扫码后要单独撤回它
 */
const sendQrcode = async (e: BilibiliLoginEvent, qrcode: Qrcode, tracker: ReturnType<typeof createMessageTracker>): Promise<unknown> => {
  const qrimg = await Render('bilibili/qrcodeImg', { share_url: qrcode.content })
  if (!qrimg || qrimg.length === 0) throw new Error('生成二维码图片失败')
  return await tracker.send(qrimg)
}

/** 把会话的失败原因翻成给用户看的话 */
const noticeOf = (error: AmagiError): string => {
  if (error.kind === 'risk') return `登录请求被B站风控拦截：${error.message}`
  if (error.code === 'COOKIE_EXPIRED') return '二维码已失效'
  return `登录未完成：${error.message}`
}

/**
 * 从二维码确认响应里取 refresh_token（后续自动续期要用）。
 * 响应体形如 `{ data: { refresh_token: '...' } }`，取不到时返回空串。
 */
const readRefreshToken = (raw: unknown): string => {
  if (typeof raw !== 'object' || raw === null) return ''
  const data = (raw as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return ''
  const token = (data as { refresh_token?: unknown }).refresh_token
  return typeof token === 'string' ? token.trim() : ''
}

/**
 * 处理哔哩哔哩扫码登录
 * @param e 消息事件
 */
export const bilibiliLogin = async (e: BilibiliLoginEvent): Promise<void> => {
  const tracker = createMessageTracker(e)
  let qrcodeMessageId: unknown
  let scanned = false

  try {
    const session = createQrcodeSession()

    const outcome = await session.watch({
      onQrcode: async (qrcode) => {
        qrcodeMessageId = await sendQrcode(e, qrcode, tracker)
      },

      onScanned: async () => {
        if (scanned) return
        scanned = true
        await tracker.send('二维码已扫码，未确认')
        if (qrcodeMessageId !== undefined) await tracker.recall(qrcodeMessageId)
      },

      onSuccess: async (credential) => {
        // 会话已把 Set-Cookie 合并成干净的 name=value 串，直接落库即可
        const refreshToken = readRefreshToken(credential.raw)
        if (!refreshToken) logger.warn('[B站登录] 本次登录未返回 refresh_token，后续无法自动续期，只能重新扫码')
        // 两个键一次写盘：分两次写时第二次失败会留下新 cookie 配旧令牌，续期必然失败；取不到令牌写空串，免得旧令牌和新 cookie 凑成一组
        if (Config.ModifyPro('cookies', { bilibili: credential.cookie, bilibiliRefreshToken: refreshToken }) === false) {
          throw new Error('保存登录凭证失败')
        }
      }
    })

    if (outcome.ok) {
      await e.reply('登录成功！用户登录凭证已保存至cookies.yaml', true)
    } else {
      logger.warn(`[B站登录] 会话结束于失败态: kind=${outcome.error.kind} code=${outcome.error.code}`)
      await e.reply(noticeOf(outcome.error), true)
    }
  } catch (error) {
    logger.error(`[B站登录] 登录流程出错: ${String(error)}`)
    await e.reply('登录过程中发生错误，请重试', true)
  } finally {
    await tracker.recallAll()
  }
}

/** SESSDATA 到期前多少天开始自动续期 */
export const BILIBILI_REFRESH_BEFORE_DAYS = 15
/** 自动续期尝试的冷却时间，避免每个定时轮都打续期接口 */
const AUTO_REFRESH_RETRY_INTERVAL_MS = 12 * 60 * 60 * 1000

let refreshing = false
let lastAutoRefreshAttemptAt = 0

/**
 * B站登录态续期：用旧 cookie + 旧 refresh_token 走官方续期通道，换回新 cookie 与新 refresh_token。
 *
 * 两者必须整组替换：服务端在续期最后一步就作废了旧令牌。续期失败时不动配置，用户可重新扫码。
 */
export const refreshBilibiliCredential = async (): Promise<{ ok: boolean, message: string }> => {
  if (refreshing) return { ok: false, message: '正在续期，请稍后再试' }

  const cookie = Config.cookies.bilibili
  if (!cookie) return { ok: false, message: '还没有配置 B站 cookie，请先执行 B站扫码登录' }
  const refreshToken = Config.bilibiliRefreshToken
  if (!refreshToken) {
    return {
      ok: false,
      message: '没有可用的续期令牌（refresh_token）：请重新执行一次 B站扫码登录，新的登录会把令牌一并保存'
    }
  }

  refreshing = true
  try {
    const result = await createAmagiClient().bilibili.refreshCredential({ cookie, refreshToken }, buildAmagiRequestConfig())
    if (!result.ok) {
      logger.warn(`[B站续期] 失败：kind=${result.error.kind} code=${result.error.code} ${result.error.message}`)
      return { ok: false, message: `B站登录态续期失败：${result.error.message}` }
    }

    // 一次写两个键：旧令牌此刻已被服务端作废，只写进去一半等于两边都用不了
    const saved = Config.saveBilibiliCredentialsIfCurrent(
      { bilibili: cookie, bilibiliRefreshToken: refreshToken },
      { bilibili: result.credential.cookie, bilibiliRefreshToken: result.credential.refreshToken }
    )
    if (saved === 'conflict') {
      return {
        ok: false,
        message: '本次续期结果未写入，保留了期间更新的凭据。本次请求使用的旧续期令牌可能已失效；如后续续期失败，请重新扫码登录。'
      }
    }
    if (saved === 'failed') {
      logger.error('[B站续期] 新凭证写入 cookies.yaml 失败')
      return { ok: false, message: 'B站已完成续期，但新凭证没能写进 cookies.yaml；旧令牌已被服务端作废，请重新执行 B站扫码登录' }
    }
    logger.mark('[B站续期] 新 cookie 与 refresh_token 已保存')
    return { ok: true, message: 'B站登录态已续期，新的 cookie 与续期令牌已保存' }
  } catch (error) {
    logger.error('[B站续期] 续期流程出错', error)
    return { ok: false, message: '续期过程中发生错误，请重试' }
  } finally {
    refreshing = false
  }
}

/**
 * 手动续期命令处理（#B站续期）
 * @param e 消息事件，只用它回复
 */
export const bilibiliRefreshLogin = async (e: Pick<BilibiliLoginEvent, 'reply'>): Promise<void> => {
  if (refreshing) {
    await e.reply('正在续期', true)
    return
  }
  await e.reply('正在续期', true)
  const result = await refreshBilibiliCredential()
  await e.reply(result.message, true)
}

/**
 * 定时推送检查登录态时调用：SESSDATA 快到期才自动续期，失败有冷却，不会每轮都打接口。
 * 续期成功后 cookie 与令牌已写回配置，后续读取自然拿到新值。
 */
export const maybeAutoRefreshBilibiliCredential = async (): Promise<void> => {
  const cookie = Config.cookies.bilibili
  if (!cookie) return
  if (!Config.bilibiliRefreshToken) return

  const state = readBilibiliCookieState(cookie)
  if (state.expiryAt === null || state.daysLeft === null) return
  if (state.daysLeft > BILIBILI_REFRESH_BEFORE_DAYS) return

  const now = Date.now()
  if (now - lastAutoRefreshAttemptAt < AUTO_REFRESH_RETRY_INTERVAL_MS) return
  lastAutoRefreshAttemptAt = now

  const result = await refreshBilibiliCredential()
  if (result.ok) {
    logger.mark('[B站续期] 登录凭证即将到期，已自动续期')
  } else {
    logger.warn(`[B站续期] 自动续期未成功：${result.message}`)
  }
}
