// dsh-web-fetch-proxy — web_fetch provider：本地直连/代理抓取，失败依次回退 TinyFetch、DeepSeek 官方 fetch。
// 注册到 ctx.web（id=dsh-web-fetch-proxy），绕开本地 fake-ip 的 SSRF 校验；HTML 先用 Readability 抽正文。
import { proxiedFetch, parseProxy } from './proxy.js'
import { extractArticle, stripHead } from './extract.js'

export const name = 'dsh-web-fetch-proxy'
export const inject = ['web', 'credentials']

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

/** 凭据解析：先查 DSH 凭据服务（按环境变量名），再查同名环境变量。与 dsh-go-quota 同模式。 */
async function resolveKey(ctx, envName) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(envName)
      if (typeof hit?.value === 'string' && hit.value.trim().length > 0) return hit.value.trim()
    } catch {}
  }
  const value = String(process.env[envName] ?? '').trim()
  return value.length > 0 ? value : null
}

const TIER_MIN_CHARS = 200

async function callTinyFetch(url, apiKey, signal) {
  const res = await fetch('https://api.fetch.tinyfish.ai', {
    method: 'POST',
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ urls: [url], format: 'markdown' }),
    signal: signal ?? AbortSignal.timeout(30000),
  })
  if (!res.ok) throw new Error(`tinyfetch HTTP ${res.status}`)
  const data = await res.json().catch(() => null)
  const hit = (data?.results ?? []).find((x) => x.url === url) ?? data?.results?.[0]
  const text = typeof hit?.text === 'string' ? hit.text.trim() : ''
  if (!text) throw new Error('tinyfetch: no text')
  return text
}

async function callDeepSeekFetchTier(url, apiKey, signal) {
  const res = await fetch('https://api.deepseek.com/v1/tools/fetch', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ url }),
    signal: signal ?? AbortSignal.timeout(30000),
  })
  if (res.status === 401 || res.status === 403) throw new Error(`deepseek fetch: auth rejected (HTTP ${res.status})`)
  if (res.status === 429) throw new Error('deepseek fetch: rate-limited (HTTP 429)')
  if (res.status !== 200) throw new Error(`deepseek fetch HTTP ${res.status}`)
  const data = await res.json().catch(() => null)
  const content = typeof data?.content === 'string' ? data.content.trim() : ''
  if (!content) throw new Error('deepseek fetch: empty content')
  return content
}

export function apply(ctx, config = {}) {
  const proxyUrl = resolveProxy(config)
  const maxBytes = config.maxBytes ?? 5 * 1024 * 1024
  const maxBodyChars = config.maxBodyChars ?? 200000
  const timeoutMs = config.timeoutMs ?? 30000

  async function localFetch(request) {
    const r = await proxiedFetch(request.url, proxyUrl, { maxBytes, timeoutMs })
    if (r.statusCode >= 400) throw new Error(`local HTTP ${r.statusCode}`)
    const kind = classifyContentType(r.headers['content-type'])
    const decoded = r.body.toString('utf8')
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
    const source = kind === 'html' ? stripHead(decoded) : decoded
    const truncatedByChars = source.length > maxBodyChars
    const content = truncatedByChars ? source.slice(0, maxBodyChars) : source
    return {
      url: r.finalUrl,
      statusCode: r.statusCode,
      body: kind === 'html' ? { kind: 'html', content } : { kind: 'text', content },
      truncated: r.truncated || truncatedByChars,
    }
  }

  const provider = {
    id: 'dsh-web-fetch-proxy',
    available: () => true,
    async fetch(request, signal) {
      const errors = []
      try {
        return await localFetch(request)
      } catch (e) {
        errors.push(`local: ${e?.message ?? String(e)}`)
      }
      try {
        const key = await resolveKey(ctx, 'TINYFISH_API_KEY')
        if (!key) throw new Error('TINYFISH_API_KEY not configured')
        const text = await callTinyFetch(request.url, key, signal)
        if (text.length < TIER_MIN_CHARS) throw new Error('tinyfish: short content')
        return { url: request.url, statusCode: 200, body: { kind: 'text', content: text }, truncated: false }
      } catch (e) {
        errors.push(`tinyfish: ${e?.message ?? String(e)}`)
      }
      try {
        const key = await resolveKey(ctx, 'DEEPSEEK_API_KEY')
        if (!key) throw new Error('DEEPSEEK_API_KEY not configured')
        const text = await callDeepSeekFetchTier(request.url, key, signal)
        if (text.length < TIER_MIN_CHARS) throw new Error('deepseek fetch: short content')
        return { url: request.url, statusCode: 200, body: { kind: 'text', content: text }, truncated: false }
      } catch (e) {
        errors.push(`deepseek: ${e?.message ?? String(e)}`)
      }
      throw new Error(`web-fetch-proxy: all tiers failed for ${request.url} (${errors.join('; ')})`)
    },
  }

  const dispose = ctx.web.registerFetchProvider(provider)
  ctx.effect(() => dispose)
  ctx.logger?.info?.(
    '[dsh-web-fetch-proxy] registered web_fetch provider (id=dsh-web-fetch-proxy, ' +
      (proxyUrl === null ? 'direct, no proxy' : 'via ' + proxyUrl) +
      ', tiers: local > tinyfish > deepseek)',
  )
}
