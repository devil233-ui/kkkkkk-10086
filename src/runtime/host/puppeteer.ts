import { isAbsolute, relative, sep } from 'node:path'

import { importHost } from './import-host.js'
import { convertScreenshotToPng, withPngScreenshot } from './screenshot-options.js'

const STATIC_HTML_FILE_KEY = '__kkkStaticHtmlFile'

export interface ScreenshotResult {
  [key: string]: unknown
}

export interface HostPuppeteer {
  screenshot(name: string, data: Record<string, unknown>): Promise<ScreenshotResult | false>
  screenshots(name: string, data: Record<string, unknown>): Promise<ScreenshotResult[] | false>
  screenshotFile(
    name: string,
    htmlPath: string,
    data: Record<string, unknown>
  ): Promise<ScreenshotResult | false>
  screenshotsFile(
    name: string,
    htmlPath: string,
    data: Record<string, unknown>
  ): Promise<ScreenshotResult[] | false>
}

interface HostPuppeteerModule {
  default: HostPuppeteerBase
}

interface HostPuppeteerBase {
  screenshot(name: string, data: Record<string, unknown>): Promise<ScreenshotResult | false>
  screenshots(name: string, data: Record<string, unknown>): Promise<ScreenshotResult[] | false>
}

type DealTemplate = (name: string, data: Record<string, unknown>) => string | false

interface YunzaiRenderer extends HostPuppeteerBase {
  dealTpl?: DealTemplate
}

interface YunzaiRendererLoader extends YunzaiRenderer {
  renderers?: Map<string, YunzaiRenderer>
}

const { default: hostPuppeteer } = await importHost<HostPuppeteerModule>('lib', 'puppeteer', 'puppeteer.js')
const yunzaiPuppeteer = hostPuppeteer as YunzaiRendererLoader

/**
 * Yunzai 的 dealTpl 用 art-template 处理每个 `tplFile` 并把它写到 temp/html 里。
 * 插件已经自己生成好完整的静态 HTML，这里只把它的相对路径交还给渲染器，跳过二次写盘；
 * 其它模板仍然走原生 dealTpl。
 */
const getStaticHtmlRelativePath = (data: Record<string, unknown>): string | false | undefined => {
  const staticHtmlPath = data[STATIC_HTML_FILE_KEY]
  if (typeof staticHtmlPath !== 'string') return undefined
  const relativePath = relative(process.cwd(), staticHtmlPath)
  const escapesRoot = relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  if (relativePath && !escapesRoot) {
    return `./${relativePath.split(sep).join('/')}`
  }
  return false
}

/**
 * `dealTpl` 是 Renderer 构造函数里绑到各个渲染器实例上的自有方法；
 * `lib/puppeteer/puppeteer.js` 导出的是 loader（配置了 renderer.name 时是那个实例本身）。
 * loader 里真正的渲染器在 `renderers` Map 上，因此两边都要补。
 */
const patchDealTemplate = (renderer: YunzaiRenderer | undefined): void => {
  const originalDealTemplate = renderer?.dealTpl
  if (!renderer || typeof originalDealTemplate !== 'function') return
  renderer.dealTpl = (name, data) => {
    const staticHtmlPath = getStaticHtmlRelativePath(data)
    if (staticHtmlPath !== undefined) return staticHtmlPath
    return originalDealTemplate.call(renderer, name, data)
  }
}

patchDealTemplate(yunzaiPuppeteer)
if (yunzaiPuppeteer.renderers instanceof Map) {
  for (const renderer of yunzaiPuppeteer.renderers.values()) patchDealTemplate(renderer)
}

const withStaticHtml = (
  htmlPath: string,
  data: Record<string, unknown>
): Record<string, unknown> => ({
  ...withPngScreenshot(data),
  tplFile: htmlPath,
  [STATIC_HTML_FILE_KEY]: htmlPath
})

const puppeteer: HostPuppeteer = {
  screenshot: async (name, data) => {
    const image = await hostPuppeteer.screenshot(name, withPngScreenshot(data))
    return image ? await convertScreenshotToPng(image) : image
  },
  screenshots: async (name, data) => {
    const images = await hostPuppeteer.screenshots(name, withPngScreenshot(data))
    return images ? await Promise.all(images.map(convertScreenshotToPng)) : images
  },
  screenshotFile: async (name, htmlPath, data) => {
    const image = await hostPuppeteer.screenshot(name, withStaticHtml(htmlPath, data))
    return image ? await convertScreenshotToPng(image) : image
  },
  screenshotsFile: async (name, htmlPath, data) => {
    const images = await hostPuppeteer.screenshots(name, withStaticHtml(htmlPath, data))
    return images ? await Promise.all(images.map(convertScreenshotToPng)) : images
  }
}

export default puppeteer
