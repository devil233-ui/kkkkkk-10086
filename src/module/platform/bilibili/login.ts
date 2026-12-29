import { createRequire } from 'node:module'
import type { AmagiError, Credential, Qrcode, WatchHandlers } from '@ikenxuan/amagi'
import Config from '@/module/utils/Config'
import { Render } from '@/module/utils/index'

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
    bilibili: { login: { qrcode: () => BilibiliQrcodeSession } }
  }
}

/**
 * 建一个 amagi v7 扫码登录会话（与 karin-plugin-kkk 的用法一致）。
 *
 * 二维码轮询、状态归一、退避和超时都在会话里完成，本文件只负责出图、发消息、落库。
 * amagi 的 package exports 在 Vite 下解析失败，沿用 Base.ts 的 CommonJS 兜底。
 */
const createQrcodeSession = (): BilibiliQrcodeSession => {
  const require = createRequire(import.meta.url)
  const amagi = require('@ikenxuan/amagi') as AmagiBilibiliLoginModule
  const proxy = Config.request?.proxy
  return amagi.createClient({
    cookies: { bilibili: '' },
    debug: false,
    request: {
      timeout: Config.request?.timeout || 15000,
      proxy: proxy?.switch
        ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
        : false
    }
  }).bilibili.login.qrcode()
}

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
        if (Config.modify('cookies', 'bilibili', credential.cookie) === false) {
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
