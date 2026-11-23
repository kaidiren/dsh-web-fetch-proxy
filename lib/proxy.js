// lib/proxy.js — 零依赖的 SOCKS5 / HTTP-CONNECT 隧道抓取（复刻 dsh-net-tools 思路并补 SOCKS5）。
import { connect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import * as zlib from 'node:zlib'

export const MAX_REDIRECTS = 5
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 30000

/** 解析代理 URL，返回 { protocol, host, port }；支持 socks5/socks5h/http/https。 */
export function parseProxy(raw) {
  if (!raw) return null
  const url = new URL(raw.includes('://') ? raw : `http://${raw}`)
  const protocol = url.protocol.replace(':', '')
  if (!['socks5', 'socks5h', 'http', 'https'].includes(protocol)) {
    throw new Error(`unsupported proxy protocol ${url.protocol}`)
  }
  return {
    protocol,
    host: url.hostname,
    port: Number(url.port) || (protocol === 'https' ? 443 : 1080),
  }
}

/** SOCKS5 握手 + CONNECT，返回已连到目标的隧道 socket。 */
function socks5Tunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: proxy.host, port: proxy.port })
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('socks5: timeout')) }, timeoutMs)
    let stage = 'greet'
    let settled = false
    const fail = (m) => { if (settled) return; settled = true; clearTimeout(timer); socket.removeAllListeners(); socket.destroy(); reject(new Error(m)) }
    socket.on('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])))
    socket.on('data', function onData(chunk) {
      try {
        if (stage === 'greet') {
          if (chunk[1] !== 0x00) return fail('socks5: auth not accepted, code=' + chunk[1])
          const h = Buffer.from(host, 'utf8')
          const req = Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h,
            Buffer.from([(port >> 8) & 0xff, port & 0xff]),
          ])
          socket.write(req)
          stage = 'connect'
        } else {
          if (chunk[1] !== 0x00) return fail('socks5: connect failed code=' + chunk[1])
          if (settled) return
          settled = true
          clearTimeout(timer)
          socket.removeListener('data', onData)
          resolve(socket)
        }
      } catch (e) { fail('socks5: ' + e.message) }
    })
    socket.on('error', (e) => fail('socks5: ' + e.message))
  })
}

/** HTTP/CONNECT 隧道。 */
function httpTunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: proxy.host, port: proxy.port })
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('http-tunnel: timeout')) }, timeoutMs)
    let settled = false
    const fail = (m) => { if (settled) return; settled = true; clearTimeout(timer); socket.removeAllListeners(); socket.destroy(); reject(new Error(m)) }
    socket.on('connect', () => socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`))
    let buf = ''
    socket.on('data', function onData(chunk) {
      buf += chunk.toString('latin1')
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      const statusLine = buf.slice(0, buf.indexOf('\r\n'))
      if (!/ 200 /.test(statusLine)) return fail('http-tunnel: ' + statusLine)
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('data', onData)
      const leftover = Buffer.from(buf.slice(idx + 4), 'latin1')
      if (leftover.length) socket.unshift(leftover)
      resolve(socket)
    })
    socket.on('error', (e) => fail('http-tunnel: ' + e.message))
  })
}

/** 直连隧道（不经过代理）。让本插件在没有代理的机器上也能用。 */
function directTunnel(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('direct: timeout')) }, timeoutMs)
    socket.on('connect', () => { clearTimeout(timer); socket.removeAllListeners('error'); resolve(socket) })
    socket.on('error', (e) => { clearTimeout(timer); reject(new Error('direct: ' + e.message)) })
  })
}

/** 建立到 target host:port 的隧道 socket；proxy 为 null/undefined 时直连。 */
export async function openTunnel(proxy, host, port, timeoutMs) {
  if (proxy === null || proxy === undefined) return directTunnel(host, port, timeoutMs)
  if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') return socks5Tunnel(proxy, host, port, timeoutMs)
  return httpTunnel(proxy, host, port, timeoutMs)
}

/** 解 chunked 传输帧。返回 { body, complete }；帧不完整时保留已完整解析的部分。 */
export function decodeChunked(buf) {
  const out = []
  let pos = 0
  let complete = false
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos)
    if (lineEnd === -1) break // 连 size 行都没收全
    let sizeLine = buf.toString('latin1', pos, lineEnd)
    const semi = sizeLine.indexOf(';') // chunk extension: 1a;foo=bar
    if (semi >= 0) sizeLine = sizeLine.slice(0, semi)
    const size = parseInt(sizeLine.trim(), 16)
    if (!Number.isFinite(size) || size < 0) break // 帧损坏，停在此处
    if (size === 0) { complete = true; break } // 末尾 chunk；trailer 丢弃
    const dataStart = lineEnd + 2
    if (dataStart + size > buf.length) {
      out.push(buf.subarray(dataStart)) // 截断：收下残段，由上层标记 truncated
      break
    }
    out.push(buf.subarray(dataStart, dataStart + size))
    pos = dataStart + size + 2 // 跳过数据后的 CRLF
  }
  return { body: Buffer.concat(out), complete }
}

/** 按 content-encoding 逆序解压。未知编码或解压失败时原样返回（不比修复前差）。 */
function decodeContentEncoding(buf, encoding, cap) {
  const encs = String(encoding).toLowerCase().split(',').map((s) => s.trim()).filter(Boolean).reverse()
  let out = buf
  for (const enc of encs) {
    if (enc === 'identity' || enc === '') continue
    const opts = { maxOutputLength: cap }
    try {
      if (enc === 'gzip' || enc === 'x-gzip') out = zlib.gunzipSync(out, opts)
      else if (enc === 'deflate') {
        // 有的服务器发 raw deflate（无 zlib 头），两种都试
        try { out = zlib.inflateSync(out, opts) } catch { out = zlib.inflateRawSync(out, opts) }
      } else if (enc === 'br') out = zlib.brotliDecompressSync(out, opts)
      else if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') out = zlib.zstdDecompressSync(out, opts)
      else return buf // 有不认识的编码：整体不动，避免解出半截
    } catch {
      return buf
    }
  }
  return out
}

/**
 * 把 socket 上收到的原始字节解成真正的响应体。
 *
 * 顺序必须是「先传输层 chunked，再表示层 content-encoding」：
 * 前者是 TCP 分帧，后者才是内容压缩。此前两步都没做，chunked 站点（几乎全部
 * 现代 Web 服务器）的 body 会以 `<hex>\r\n` 开头、以 `\r\n0\r\n\r\n` 结尾，
 * Readability 抽不到正文时这些帧行会直接进 Markdown。
 *
 * @returns {{ body: Buffer, truncated: boolean }}
 */
export function decodeResponseBody(raw, headers = {}, maxBytes = DEFAULT_MAX_BYTES) {
  let body = raw
  let truncated = false
  const te = String(headers['transfer-encoding'] || '').toLowerCase()
  if (te.includes('chunked')) {
    const r = decodeChunked(body)
    body = r.body
    if (!r.complete) truncated = true
  }
  const ce = String(headers['content-encoding'] || '').trim()
  if (ce && ce.toLowerCase() !== 'identity') {
    const cap = Math.max(maxBytes * 4, maxBytes + 1024 * 1024)
    const decoded = decodeContentEncoding(body, ce, cap)
    if (decoded === body) truncated = true // 解压失败：保留原样，并如实告知调用方「这不是可读正文」
    body = decoded
  }
  if (body.length > maxBytes) {
    body = body.subarray(0, maxBytes)
    truncated = true
  }
  return { body, truncated }
}

/** 通过已建立的隧道做一次 HTTP(S) 请求，返回 { status, headers, body, truncated }。 */
export function requestThroughTunnel(socket, target, { method = 'GET', headers = {} } = {}, { timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const isHttps = target.protocol === 'https:'
    let settled = false
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`request: timeout after ${timeoutMs}ms`)) }, timeoutMs)
    const settle = (status, respHeaders, body, truncated) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ status, headers: respHeaders, body, truncated }) }
    const fail = (m) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); reject(new Error(m)) }

    let buffer = Buffer.alloc(0)
    let seen = false // 是否已看到响应头
    let status = 0
    let respHeaders = {}
    let chunks = []
    let total = 0
    let truncated = false

    // 原始字节上限放宽：chunked 头尾与 gzip 都会让「传输字节」多于「正文字节」，
    // 真正的 maxBytes 在解码后裁（对未压缩的响应两者等价）。
    const rawCap = Math.max(maxBytes * 4, maxBytes + 64 * 1024)

    /** 把已收到的原始字节解成最终 body（chunked → content-encoding → 裁到 maxBytes）。 */
    const finalize = (hitRawCap) => {
      const decoded = decodeResponseBody(Buffer.concat(chunks), respHeaders, maxBytes)
      return { body: decoded.body, truncated: Boolean(hitRawCap || truncated || decoded.truncated) }
    }

    const pushBody = (data) => {
      chunks.push(data)
      total += data.length
      if (total >= rawCap) {
        truncated = true
        socket.removeListener('data', onData)
        socket.destroy()
        const fin = finalize(true)
        settle(status, respHeaders, fin.body, fin.truncated)
      }
    }

    const onData = (chunk) => {
      if (!seen) {
        buffer = Buffer.concat([buffer, chunk])
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        const rawHead = buffer.slice(0, idx).toString('latin1')
        const lines = rawHead.split('\r\n')
        const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(lines[0])
        if (!m) return fail('bad status line: ' + lines[0])
        status = Number(m[1])
        const h = {}
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i].indexOf(':')
          if (c > 0) h[lines[i].slice(0, c).toLowerCase()] = lines[i].slice(c + 1).trim()
        }
        respHeaders = h
        seen = true
        const bodyStart = idx + 4
        if (bodyStart < buffer.length) pushBody(buffer.slice(bodyStart))
        buffer = Buffer.alloc(0)
      } else {
        pushBody(chunk)
      }
    }

    const writeOver = (stream) => {
      const requestTarget = target.pathname + target.search
      const hdrs = {
        Host: target.host,
        'User-Agent': 'dsh-web-fetch-proxy/0.1',
        Accept: 'text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.8',
        'Accept-Encoding': 'identity',
        Connection: 'close',
        ...headers,
      }
      const headStr = Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join('\r\n')
      stream.on('data', onData)
      stream.on('end', () => {
        if (settled) return
        if (!seen) return
        settled = true
        clearTimeout(timer)
        const fin = finalize(false)
        resolve({ status, headers: respHeaders, body: fin.body, truncated: fin.truncated })
      })
      stream.on('error', (e) => fail('stream: ' + e.message))
      stream.write(`${method} ${requestTarget} HTTP/1.1\r\n${headStr}\r\n\r\n`)
    }

    if (isHttps) {
      const tlsSock = tlsConnect({ socket, servername: target.hostname, ALPNProtocols: ['http/1.1'] }, () => writeOver(tlsSock))
      tlsSock.on('error', (e) => fail('tls: ' + e.message))
    } else {
      writeOver(socket)
    }
  })
}

/** 走代理抓取一个 URL（带重定向、大小、超时）。返回 { statusCode, headers, body, finalUrl, truncated }。 */
export async function proxiedFetch(rawUrl, proxy, opts = {}) {
  // proxy 为字符串时解析；空串按“直连”处理（parseProxy 返回 null）；对象原样使用。
  const p = typeof proxy === 'string' ? parseProxy(proxy) : proxy ?? null
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let current = new URL(rawUrl)
  let redirects = 0
  for (;;) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('only http/https supported')
    const tunnel = await openTunnel(p, current.hostname, Number(current.port) || (current.protocol === 'https:' ? 443 : 80), timeoutMs)
    try {
      const result = await requestThroughTunnel(tunnel, current, { method: 'GET' }, { timeoutMs, maxBytes })
      tunnel.destroy()
      if ([301, 302, 303, 307, 308].includes(result.status)) {
        const loc = (result.headers['location'] || '').trim()
        if (!loc) throw new Error('redirect without location (HTTP ' + result.status + ')')
        if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects')
        current = new URL(loc, current)
        redirects++
        continue
      }
      return {
        statusCode: result.status,
        headers: result.headers,
        body: result.body,
        finalUrl: current.toString(),
        truncated: result.truncated,
      }
    } finally {
      tunnel.destroy()
    }
  }
}
