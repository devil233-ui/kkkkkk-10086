import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/module/utils/Config', () => ({ default: {} }))
vi.mock('@/module/utils/Version', () => ({ default: { pluginPath: '.' } }))
import { createXhsLogin, validatedLoginCookie, validVerifyUrl, type WatchOptions } from '../src/module/platform/xiaohongshu/login'

const credential = {
  cookie: 'a1=device; web_session=account-session',
  raw: { code: 0, success: true, data: { login_info: { session: 'account-session' } } }
}
const event = () => ({ reply: vi.fn(async (_: unknown) => ({ message_id: 'msg' })), bot: { recallMsg: vi.fn(async () => {}) } })
afterEach(() => vi.useRealTimers())

describe('小红书正式凭据边界', () => {
  it('拒绝只有游客Cookie的成功误报', () => {
    expect(validatedLoginCookie({ cookie: 'a1=guest; web_session=guest', raw: { code: 0, success: true, data: {} } })).toBeUndefined()
  })
  it('要求成功响应、正式session和Cookie一致且无注入', () => {
    expect(validatedLoginCookie(credential)).toBe(credential.cookie)
    expect(validatedLoginCookie({ ...credential, raw: { ...credential.raw, success: false } })).toBeUndefined()
    expect(validatedLoginCookie({ ...credential, cookie: 'a1=d; web_session=other' })).toBeUndefined()
    expect(validatedLoginCookie({ ...credential, cookie: credential.cookie + '; web_session=account-session' })).toBeUndefined()
    expect(validatedLoginCookie({ ...credential, cookie: credential.cookie + '\r\nX-Test: value' })).toBeUndefined()
  })
  it('仅允许官方HTTPS安全验证页面', () => {
    expect(validVerifyUrl('https://www.xiaohongshu.com/website-login/captcha')).toBe(true)
    for (const url of ['http://www.xiaohongshu.com', 'https://xiaohongshu.com.evil.test', 'https://evil.test', 'https://user@xiaohongshu.com']) expect(validVerifyUrl(url)).toBe(false)
  })
})

describe('小红书登录生命周期', () => {
  it('正式成功后只保存一次并撤回二维码', async () => {
    const saveCookie = vi.fn()
    const e = event()
    const login = createXhsLogin({ saveCookie, image: async () => 'image', createSession: () => ({ watch: async options => {
      await options.onQrcode({ content: 'qr' })
      await options.onScanned()
      return { ok: true, credential }
    } }) })
    await login(e)
    expect(saveCookie).toHaveBeenCalledExactlyOnceWith(credential.cookie)
    expect(e.bot.recallMsg).toHaveBeenCalled()
    expect(e.reply).toHaveBeenLastCalledWith('小红书登录成功，登录凭据已保存', true)
  })
  it('游客误报不覆盖原凭据', async () => {
    const saveCookie = vi.fn()
    const login = createXhsLogin({ saveCookie, image: async () => '', createSession: () => ({ watch: async () => ({ ok: true, credential: { cookie: 'web_session=guest' } }) }) })
    await login(event())
    expect(saveCookie).not.toHaveBeenCalled()
  })
  it('超时释放并发锁，迟到成功不能写配置', async () => {
    vi.useFakeTimers()
    const saveCookie = vi.fn()
    let resolve: (value: { ok: true; credential: typeof credential }) => void = () => {}
    const watch = vi.fn(() => new Promise<{ ok: true; credential: typeof credential }>(done => { resolve = done }))
    const login = createXhsLogin({ saveCookie, image: async () => '', createSession: () => ({ watch }) })
    const first = login(event(), { totalTimeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(1)
    const second = event()
    await login(second)
    expect(second.reply).toHaveBeenCalledWith(expect.stringContaining('已有小红书登录'), true)
    await vi.advanceTimersByTimeAsync(100)
    await first
    resolve({ ok: true, credential })
    await Promise.resolve()
    expect(saveCookie).not.toHaveBeenCalled()
    const third = login(event(), { totalTimeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(101)
    await third
    expect(watch).toHaveBeenCalledTimes(2)
  })
  it('安全验证必须明确回复已完成', async () => {
    const saveCookie = vi.fn()
    const challenge = { kind: 'captcha', imageUrl: 'https://www.xiaohongshu.com/website-login/captcha' }
    const login = createXhsLogin({ saveCookie, image: async () => '', createSession: () => ({ watch: async options => {
      await options.onChallenge(challenge)
      return { ok: true, credential }
    } }) })
    await login(event(), { waitForVerify: async () => '取消' })
    expect(saveCookie).not.toHaveBeenCalled()
    await login(event(), { waitForVerify: async () => '已完成' })
    expect(saveCookie).toHaveBeenCalledTimes(1)
  })
  it('异常通知和撤回挂起后仍释放登录锁', async () => {
    vi.useFakeTimers()
    const saveCookie = vi.fn()
    const watch = vi.fn(async () => { throw new Error('transport secret') })
    const e = event()
    e.reply.mockImplementation(async message => {
      if (String(message).includes('过程失败')) return await new Promise<never>(() => {})
      return { message_id: 'msg' }
    })
    const login = createXhsLogin({ saveCookie, image: async () => '', createSession: () => ({ watch }) })
    const first = login(e)
    await vi.advanceTimersByTimeAsync(5001)
    await first
    await login(event())
    expect(watch).toHaveBeenCalledTimes(2)
    const stuck = event()
    stuck.bot.recallMsg.mockImplementation(async () => await new Promise<never>(() => {}))
    const successWatch = vi.fn(async (options: WatchOptions) => {
      await options.onQrcode({ content: 'qr' })
      return { ok: true as const, credential }
    })
    const success = createXhsLogin({ saveCookie, image: async () => '', createSession: () => ({ watch: successWatch }) })
    const task = success(stuck)
    await vi.advanceTimersByTimeAsync(5001)
    await task
    await success(event())
    expect(successWatch).toHaveBeenCalledTimes(2)
  })
  it('保存失败不报成功，保存后通知失败不谎报配置未变', async () => {
    const e = event()
    const login = createXhsLogin({ saveCookie: () => { throw new Error('disk secret') }, image: async () => '', createSession: () => ({ watch: async () => ({ ok: true, credential }) }) })
    await login(e)
    expect(JSON.stringify(e.reply.mock.calls)).not.toContain('登录成功')
    expect(JSON.stringify(e.reply.mock.calls)).not.toContain('disk secret')
    const saved = vi.fn()
    const afterSave = event()
    afterSave.reply.mockImplementation(async message => {
      if (String(message).includes('登录成功')) throw new Error('adapter failed')
      return { message_id: 'msg' }
    })
    await createXhsLogin({ saveCookie: saved, image: async () => '', createSession: () => ({ watch: async () => ({ ok: true, credential }) }) })(afterSave)
    expect(saved).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(afterSave.reply.mock.calls)).not.toContain('未被本次登录替换')
  })
  it('待扫码超时中止且不泄漏异常里的凭据', async () => {
    vi.useFakeTimers()
    const e = event()
    const saveCookie = vi.fn()
    let captured: WatchOptions | undefined
    const login = createXhsLogin({ saveCookie, image: async () => 'image', createSession: () => ({ watch: async options => {
      captured = options
      await options.onQrcode({ content: 'qr' })
      return await new Promise<never>(() => {})
    } }) })
    const task = login(e, { scanTimeoutMs: 10, totalTimeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(11)
    await task
    expect(captured?.signal.aborted).toBe(true)
    expect(saveCookie).not.toHaveBeenCalled()
    const fail = createXhsLogin({ saveCookie, image: async () => '', createSession: () => { throw new Error('secret-cookie') } })
    await fail(e)
    expect(JSON.stringify(e.reply.mock.calls)).not.toContain('secret-cookie')
  })
})
