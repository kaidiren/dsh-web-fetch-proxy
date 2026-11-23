import { proxiedFetch } from '../lib/proxy.js'
import { extractArticle, stripHead } from '../lib/extract.js'

const urls = ['https://example.com/', 'https://news.ycombinator.com/', 'https://blog.cloudflare.com/']
for (const url of urls) {
  try {
    const r = await proxiedFetch(url, null, { timeoutMs: 15000, maxBytes: 512000 })
    const html = r.body.toString('utf8')
    const article = extractArticle(html, r.finalUrl)
    const text = article ? article.content : stripHead(html)
    const frames = (text.match(/\r\n[0-9a-fA-F]{1,8}\r\n/g) || []).length
    const cr = (text.match(/\r/g) || []).length
    console.log(url, '| article=' + (article ? 'yes' : 'no'), '| chars=' + text.length, '| frame-like=' + frames, '| CR=' + cr)
  } catch (e) {
    console.log(url, 'FAIL', e.message)
  }
}
