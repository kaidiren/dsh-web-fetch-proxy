// dsh-web-fetch-proxy — 把 net_fetch 的"走代理抓取"逻辑做成 web_fetch 的 fetch provider。
// 注册到 ctx.web，让 web_fetch 工具通过配置的 SOCKS5/HTTP 代理抓取（绕开本地 fake-ip）。
//
// HTML 页面先用 Readability 抽正文再交给 dsh-tool-web 转 Markdown：效果对齐官方
// Fetch API 返回的 Markdown 正文，避免整页原始 HTML 在 200k 字符处从 <head> 的
// 内联 CSS 里被腰斩。抽取失败/正文过短时回退到原来的直抓 + 字符截断。
import { proxiedFetch, parseProxy } from './proxy.js'
import { extractArticle, stripHead } from './extract.js'

export const name = 'dsh-web-fetch-proxy'
export const inject = ['web']

// 代理是可选配置，不再硬编码默认值（旧版回落到 socks5://127.0.0.1:1086，导致没有代理的机器
// 一装就抓不到东西）。
//
// config.proxy 取值：
//   'socks5://127.0.0.1:1086' / 'http://host:port'  → 走该代理
//   '' / false / 'direct' / 'none'                  → 直连（不经过代理）
//   未设置（undefined / null）                      → 依次读 DSH_NET_PROXY、HTTPS_PROXY、HTTP_PROXY；
//                                                     都没有则直连
const ENV_PROXY =
  process.env.DSH_NET_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ''

/** 把 config.proxy 解析成代理 URL 字符串，或用 null 表示直连。 */
function resolveProxy(config) {
  const configured = config.proxy
  if (configured === undefined || configured === null) return ENV_PROXY.trim() || null
  if (configured === false) return null
  const raw = String(configured).trim()
  if (raw === '' || raw.toLowerCase() === 'direct' || raw.toLowerCase() === 'none') return null
  return raw
}

function classifyContentType(contentType) {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime.startsWith('text/')) return 'text'
  if (mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml')) return 'text'
  return 'text'
}

export function apply(ctx, config = {}) {
  // string 表示走代理，null 表示直连（proxiedFetch 两者都支持）。
  const proxyUrl = resolveProxy(config)
  const maxBytes = config.maxBytes ?? 5 * 1024 * 1024
  const maxBodyChars = config.maxBodyChars ?? 200000
  const timeoutMs = config.timeoutMs ?? 30000

  const provider = {
    id: 'proxy',
    available: () => true,
    async fetch(request, signal) {
      const r = await proxiedFetch(request.url, proxyUrl, { maxBytes, timeoutMs })
      const kind = classifyContentType(r.headers['content-type'])
      const decoded = r.body.toString('utf8')

      // HTML：先抽正文，抽到就返回干净片段（交给 dsh-tool-web 的 turndown 转 Markdown）。
      if (kind === 'html') {
        const article = extractArticle(decoded, r.finalUrl)
        if (article !== null) {
          ctx.logger?.info?.(
            `[dsh-web-fetch-proxy] extracted article ${article.content.length} chars from ${request.url}`,
          )
          return {
            url: r.finalUrl,
            statusCode: r.statusCode,
            body: { kind: 'html', content: article.content },
            truncated: r.truncated || article.truncated,
          }
        }
        ctx.logger?.warn?.(
          `[dsh-web-fetch-proxy] readability found no article for ${request.url}; falling back to raw body`,
        )
      }

      // 回退路径：HTML 至少先剥掉 <head>，避免内联 CSS 把字符配额吃光。
      const source = kind === 'html' ? stripHead(decoded) : decoded
      const truncatedByChars = source.length > maxBodyChars
      const content = truncatedByChars ? source.slice(0, maxBodyChars) : source
      return {
        url: r.finalUrl,
        statusCode: r.statusCode,
        body: kind === 'html' ? { kind: 'html', content } : { kind: 'text', content },
        truncated: r.truncated || truncatedByChars,
      }
    },
  }

  const dispose = ctx.web.registerFetchProvider(provider)
  ctx.effect(() => dispose)
  ctx.logger?.info?.(
    '[dsh-web-fetch-proxy] registered web_fetch provider (id=proxy, ' +
      (proxyUrl === null ? 'direct, no proxy' : 'via ' + proxyUrl) +
      ')',
  )
}
