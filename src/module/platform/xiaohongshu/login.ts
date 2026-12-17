import { createRequire } from 'node:module'
import { join } from 'node:path'
import QRCode from 'qrcode'
import Config from '@/module/utils/Config'
import Version from '@/module/utils/Version'

// Adapted from karin-plugin-kkk 2.45.3 (e97c1c8), GPL-3.0-only.
// Its login protocol lives in Amagi. Keep this dependency isolated from parsing.
export interface XhsLoginEvent {
  reply: (message: unknown, quote?: boolean) => Promise<unknown>
  bot?: { recallMsg?: (event: unknown, id: unknown) => Promise<unknown> }
}
interface Credential { cookie: string; raw?: unknown }
interface LoginError { kind?: string; code?: string }
interface Challenge { kind: string; imageUrl?: string }
export interface WatchOptions {
  signal: AbortSignal
  timeoutMs: number
  onQrcode: (qr: { content: string }) => Promise<void>
  onScanned: () => Promise<void>
  onChallenge: (challenge: Challenge) => Promise<{ ticket: string }>
}
type Outcome = { ok: true; credential: Credential } | { ok: false; error: LoginError }
export interface XhsLoginDependencies {
  createSession: (signal: AbortSignal) => { watch: (options: WatchOptions) => Promise<Outcome> }
  saveCookie: (cookie: string) => void | Promise<void>
  image: (content: string) => Promise<unknown>
}
export interface XhsLoginOptions {
  waitForVerify?: (prompt: string) => Promise<string>
  scanTimeoutMs?: number
  totalTimeoutMs?: number
}
class LoginStopped extends Error {}
const bounded = async <T>(task: Promise<T>, timeoutMs = 5000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LoginStopped('消息发送超时')), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined

/** A guest also has web_session. Require the final exchange's explicit session. */
export const validatedLoginCookie = (credential: Credential): string | undefined => {
  const body = record(credential.raw)
  const info = record(record(body?.data)?.login_info)
  const session = info?.session
  if (body?.code !== 0 || body.success !== true || typeof session !== 'string' || !session.trim()) return undefined
  if (/[;\r\n]/.test(session) || /[\r\n]/.test(credential.cookie)) return undefined
  const pairs = credential.cookie.split(';').map(pair => pair.trim())
  const values = (name: string) => pairs.filter(pair => pair.startsWith(`${name}=`)).map(pair => pair.slice(name.length + 1))
  const sessions = values('web_session')
  if (sessions.length !== 1 || sessions[0] !== session || !values('a1')[0]) return undefined
  return credential.cookie
}

/** Only hand the user an HTTPS verification page owned by Xiaohongshu. */
export const validVerifyUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (url.hostname === 'xiaohongshu.com' || url.hostname.endsWith('.xiaohongshu.com'))
  } catch { return false }
}

const defaultDependencies: XhsLoginDependencies = {
  createSession: signal => {
    const load = createRequire(join(Version.pluginPath, 'vendor/xhs-login/package.json'))
    const amagi = load('./node_modules/@ikenxuan/amagi') as {
      createClient: (options: Record<string, unknown>) => {
        xiaohongshu: { login: { qrcode: () => ReturnType<XhsLoginDependencies['createSession']> } }
      }
    }
    const proxy = Config.request?.proxy
    return amagi.createClient({
      debug: false,
      request: {
        signal,
        timeout: Math.min(Config.request?.timeout || 15000, 30000),
        proxy: proxy?.switch
          ? { host: proxy.host, port: Number(proxy.port), protocol: proxy.protocol, auth: proxy.auth }
          : false
      }
    }).xiaohongshu.login.qrcode()
  },
  saveCookie: cookie => {
    if (!Config.modify('cookies', 'xiaohongshu', cookie)) throw new LoginStopped('登录凭据保存失败，请检查配置目录是否可写后重新登录')
  },
  image: async content => segment.image(await QRCode.toBuffer(content, { width: 360, margin: 3 }))
}

/** One process-wide session: all masters write the same platform credential. */
export const createXhsLogin = (dependencies: XhsLoginDependencies) => {
  let busy = false
  return async (event: XhsLoginEvent, options: XhsLoginOptions = {}): Promise<boolean> => {
    if (busy) {
      await event.reply('已有小红书登录正在进行，请完成或等待本次登录结束', true)
      return true
    }
    busy = true
    const controller = new AbortController()
    const messageIds: unknown[] = []
    let scanned = false
    let scanTimer: ReturnType<typeof setTimeout> | undefined
    let totalTimer: ReturnType<typeof setTimeout> | undefined
    let abortNotice = '小红书登录超时，请重新发送登录指令'
    const checkActive = () => {
      if (controller.signal.aborted) throw new LoginStopped(abortNotice)
    }
    // Bound reply/context waits as well as network calls. Late completions cannot save.
    const pending = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new LoginStopped(abortNotice)), { once: true })
    })
    void pending.catch(() => {})
    const guard = async <T>(task: Promise<T>): Promise<T> => await Promise.race([task, pending])
    const recall = async () => {
      const ids = messageIds.splice(0)
      await Promise.all(ids.map(async id => {
        try { await bounded(Promise.resolve(event.bot?.recallMsg?.(event, id))) } catch { /* Already recalled, expired or unavailable. */ }
      }))
    }
    const sendTracked = async (message: unknown) => {
      checkActive()
      const sent = await event.reply(message, true)
      const id = record(sent)?.message_id ?? record(sent)?.messageId
      if (id !== undefined) messageIds.push(id)
      if (controller.signal.aborted) { await recall(); checkActive() }
    }
    try {
      totalTimer = setTimeout(() => controller.abort(), options.totalTimeoutMs ?? 290000)
      await guard(event.reply('正在获取小红书登录二维码，请稍候', true))
      const session = dependencies.createSession(controller.signal)
      const outcome = await guard(session.watch({
        signal: controller.signal,
        timeoutMs: options.totalTimeoutMs ?? 290000,
        onQrcode: async qr => {
          checkActive()
          await guard(sendTracked(['请使用小红书APP扫码，并在手机上确认登录（110秒内扫码）', await dependencies.image(qr.content)]))
          scanTimer = setTimeout(() => {
            if (!scanned) { abortNotice = '等待扫码超时，请重新发送小红书登录指令'; controller.abort() }
          }, options.scanTimeoutMs ?? 110000)
        },
        onScanned: async () => {
          checkActive()
          if (scanned) return
          scanned = true
          clearTimeout(scanTimer)
          await guard(recall())
          await guard(sendTracked('二维码已扫描，请在手机上确认登录'))
        },
        onChallenge: async challenge => {
          checkActive()
          scanned = true
          clearTimeout(scanTimer)
          await guard(recall())
          if (challenge.kind !== 'captcha' || !validVerifyUrl(challenge.imageUrl || '') || !options.waitForVerify) {
            throw new LoginStopped('小红书要求额外验证，本次无法继续，请稍后重新登录')
          }
          await guard(sendTracked(`小红书要求安全验证，请打开下面的官方页面完成验证：\n${challenge.imageUrl}`))
          const answer = await guard(options.waitForVerify('完成验证后，请在120秒内回复「已完成」；回复其他内容将取消登录'))
          checkActive()
          if (answer.trim() !== '已完成') throw new LoginStopped('未确认完成验证，小红书登录已取消')
          return { ticket: '' }
        }
      }))
      checkActive()
      if (!outcome.ok) {
        const notice = outcome.error.kind === 'risk'
          ? '小红书暂时拦截了登录请求，请稍后重试'
          : outcome.error.code === 'COOKIE_EXPIRED'
            ? '小红书二维码已失效，请重新登录'
            : '未能完成小红书登录，请稍后重试；原登录配置已保留'
        throw new LoginStopped(notice)
      }
      const cookie = validatedLoginCookie(outcome.credential)
      if (!cookie) throw new LoginStopped('未取得有效的正式登录凭据，原登录配置已保留，请重新登录')
      checkActive()
      await dependencies.saveCookie(cookie)
      clearTimeout(totalTimer)
      await recall()
      await bounded(event.reply('小红书登录成功，登录凭据已保存', true)).catch(() => {})
    } catch (error) {
      // Do not log raw errors: transport exceptions may contain credentials/signatures.
      await bounded(event.reply(error instanceof LoginStopped ? error.message : '小红书登录过程失败，原登录配置未被本次登录替换，请稍后重试', true)).catch(() => {})
    } finally {
      clearTimeout(scanTimer)
      clearTimeout(totalTimer)
      controller.abort()
      try { await recall() } finally { busy = false }
    }
    return true
  }
}

export const xhsLogin = createXhsLogin(defaultDependencies)
