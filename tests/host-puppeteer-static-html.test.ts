import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

type FakeRenderer = {
  id: string
  dealTpl: ReturnType<typeof vi.fn>
  screenshot: ReturnType<typeof vi.fn>
  screenshots: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => {
  const createRenderer = (id: string): FakeRenderer => {
    const renderer: FakeRenderer = {
      id,
      dealTpl: vi.fn((name: string, data: Record<string, unknown>) => `./temp/html/${name}/${String(data.saveId ?? '')}.html`),
      screenshot: vi.fn(),
      screenshots: vi.fn()
    }
    renderer.screenshot.mockImplementation(async (name: string, data: Record<string, unknown>) => {
      const savePath = (renderer.dealTpl as (n: string, d: Record<string, unknown>) => unknown)(name, data)
      return { data: savePath }
    })
    return renderer
  }

  const createLoader = (): {
    renderers: Map<string, FakeRenderer>
    screenshot: ReturnType<typeof vi.fn>
    screenshots: ReturnType<typeof vi.fn>
    dealTpl?: (name: string, data: Record<string, unknown>) => string | false
  } => {
    const puppeteer = createRenderer('puppeteer')
    const shotium = createRenderer('shotium')
    return {
      renderers: new Map<string, FakeRenderer>([['puppeteer', puppeteer], ['shotium', shotium]]),
      screenshot: vi.fn(async (name: string, data: Record<string, unknown>) => puppeteer.screenshot(name, data)),
      screenshots: vi.fn(async (name: string, data: Record<string, unknown>) => [await puppeteer.screenshot(name, data)]),
      dealTpl: undefined
    }
  }

  return {
    createRenderer,
    createLoader,
    importHost: vi.fn()
  }
})

vi.mock('@/runtime/host/import-host', () => ({
  importHost: mocks.importHost
}))

const staticHtmlPath = (): string =>
  join(process.cwd(), 'temp', 'html', 'kkkkkk-10086-ktr-abc', 'card.html')

const loadHost = async (host: unknown) => {
  vi.resetModules()
  mocks.importHost.mockResolvedValueOnce({ default: host as never })
  return await import('@/runtime/host/puppeteer')
}

describe('插件静态 HTML 的 dealTpl 补丁', () => {
  it('截图时直接返回插件生成的 html 路径，不再写宿主 temp/html 副本', async () => {
    const loader = mocks.createLoader()
    const originalDealTpl = loader.renderers.get('puppeteer')!.dealTpl
    const mod = await loadHost(loader)
    const image = await mod.default.screenshotFile(
      'kkkkkk-10086/react/bilibili/dynamic',
      staticHtmlPath(),
      { saveId: 'card-uuid' }
    )
    expect(image).toEqual({ data: './temp/html/kkkkkk-10086-ktr-abc/card.html' })
    expect(originalDealTpl).not.toHaveBeenCalled()
  })

  it('loader 下每个渲染器实例（含 shotium）都打上补丁', async () => {
    const loader = mocks.createLoader()
    const shotium = loader.renderers.get('shotium')!
    await loadHost(loader)
    const image = await shotium.screenshot('x/y', {
      tplFile: staticHtmlPath(),
      __kkkStaticHtmlFile: staticHtmlPath(),
      saveId: 'card-uuid'
    })
    expect(image).toEqual({ data: './temp/html/kkkkkk-10086-ktr-abc/card.html' })
  })

  it('普通云崽模板（无静态标记）仍走原生 dealTpl', async () => {
    const loader = mocks.createLoader()
    const puppeteerRenderer = loader.renderers.get('puppeteer')!
    const originalDealTpl = puppeteerRenderer.dealTpl
    const mod = await loadHost(loader)
    const image = await mod.default.screenshot('some/template', { saveId: 'plain' })
    expect(image).toEqual({ data: './temp/html/some/template/plain.html' })
    expect(originalDealTpl).toHaveBeenCalledWith(
      'some/template',
      expect.objectContaining({ saveId: 'plain' })
    )
  })

  it('静态 html 路径跑出 cwd 时拒绝透传，不把外部文件交给渲染器', async () => {
    const loader = mocks.createLoader()
    const mod = await loadHost(loader)
    const outside = join(process.cwd(), '..', 'outside.html')
    const image = await mod.default.screenshotFile(
      'kkkkkk-10086/react/bilibili/dynamic',
      outside,
      { saveId: 'card-uuid' }
    )
    expect(image).toEqual({ data: false })
  })
})

describe('宿主导出的是单个渲染器实例（配置了 renderer.name）', () => {
  it('直接给这个实例的 dealTpl 打补丁', async () => {
    const solo = mocks.createRenderer('puppeteer')
    const baseScreenshot = solo.screenshot
    const soloHost = Object.assign(solo, {
      screenshot: vi.fn(async (name: string, data: Record<string, unknown>) => baseScreenshot(name, data)),
      screenshots: vi.fn()
    })
    const mod = await loadHost(soloHost)
    const image = await mod.default.screenshotFile(
      'kkkkkk-10086/react/bilibili/dynamic',
      staticHtmlPath(),
      { saveId: 'card-uuid' }
    )
    expect(image).toEqual({ data: './temp/html/kkkkkk-10086-ktr-abc/card.html' })
  })
})
