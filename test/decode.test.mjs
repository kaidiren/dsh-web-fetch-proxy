import test from 'node:test'
import assert from 'node:assert/strict'
import * as zlib from 'node:zlib'
import { decodeChunked, decodeResponseBody } from '../lib/proxy.js'

// 注意：二进制负载（gzip 等）必须直接传 Buffer——
// Buffer.from(latin1字符串) 会按 UTF-8 重新编码，把 0x80-0xFF 破坏成多字节。
const chunk = (s) => {
  const data = Buffer.isBuffer(s) ? s : Buffer.from(s)
  return Buffer.concat([Buffer.from(data.length.toString(16) + '\r\n'), data, Buffer.from('\r\n')])
}

test('单 chunk + 末尾 0 块', () => {
  const raw = Buffer.concat([chunk('hello'), Buffer.from('0\r\n\r\n')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), 'hello')
  assert.equal(r.complete, true)
})

test('多 chunk 按序拼接', () => {
  const raw = Buffer.concat([chunk('foo'), chunk('bar'), chunk('baz'), Buffer.from('0\r\n\r\n')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), 'foobarbaz')
  assert.equal(r.complete, true)
})

test('chunk extension 被忽略', () => {
  const raw = Buffer.concat([Buffer.from('5;name=value\r\n'), Buffer.from('hello'), Buffer.from('\r\n0\r\n\r\n')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), 'hello')
  assert.equal(r.complete, true)
})

test('trailer 被丢弃', () => {
  const raw = Buffer.concat([chunk('x'), Buffer.from('0\r\nX-Trace: 1\r\n\r\n')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), 'x')
  assert.equal(r.complete, true)
})

test('大写十六进制', () => {
  const raw = Buffer.concat([Buffer.from('A\r\n'), Buffer.from('0123456789'), Buffer.from('\r\n0\r\n\r\n')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), '0123456789')
  assert.equal(r.complete, true)
})

test('帧被截断：保留已完整解析的部分并标记未完成', () => {
  const raw = Buffer.concat([chunk('abc'), Buffer.from('10\r\n'), Buffer.from('partial')])
  const r = decodeChunked(raw)
  assert.equal(r.body.toString(), 'abcpartial')
  assert.equal(r.complete, false)
})

test('损坏的 size 行：停在该处，不抛异常', () => {
  const raw = Buffer.from('zz\r\nabc')
  const r = decodeChunked(raw)
  assert.equal(r.body.length, 0)
  assert.equal(r.complete, false)
})

test('空响应', () => {
  const r = decodeChunked(Buffer.alloc(0))
  assert.equal(r.body.length, 0)
  assert.equal(r.complete, false)
})

test('chunked + 头部解出正文', () => {
  const html = '<!doctype html><h1>hi</h1>'
  const raw = Buffer.concat([chunk(html), Buffer.from('0\r\n\r\n')])
  const { body, truncated } = decodeResponseBody(raw, { 'transfer-encoding': 'chunked' })
  assert.equal(body.toString(), html)
  assert.equal(truncated, false)
})

test('content-encoding: gzip', () => {
  const plain = Buffer.from('<html>gzip body</html>')
  const { body, truncated } = decodeResponseBody(zlib.gzipSync(plain), { 'content-encoding': 'gzip' })
  assert.equal(body.toString(), plain.toString())
  assert.equal(truncated, false)
})

test('chunked 与 gzip 叠加：先解帧再解压', () => {
  const plain = Buffer.from('<html>both</html>')
  const gz = zlib.gzipSync(plain)
  const raw = Buffer.concat([chunk(gz), Buffer.from('0\r\n\r\n')])
  const r = decodeResponseBody(raw, { 'transfer-encoding': 'chunked', 'content-encoding': 'gzip' })
  assert.equal(r.body.toString(), plain.toString())
  assert.equal(r.truncated, false)
})

test('identity / 无编码：原样', () => {
  const raw = Buffer.from('plain')
  const r = decodeResponseBody(raw, { 'content-encoding': 'identity' })
  assert.equal(r.body.toString(), 'plain')
  assert.equal(r.truncated, false)
})

test('未知编码：原样返回并标记', () => {
  const raw = Buffer.from('not-really-encoded')
  const r = decodeResponseBody(raw, { 'content-encoding': 'snappy' })
  assert.equal(r.body.toString(), 'not-really-encoded')
  assert.equal(r.truncated, true)
})

test('解码后按 maxBytes 裁剪', () => {
  const raw = Buffer.concat([chunk('x'.repeat(100)), Buffer.from('0\r\n\r\n')])
  const r = decodeResponseBody(raw, { 'transfer-encoding': 'chunked' }, 10)
  assert.equal(r.body.length, 10)
  assert.equal(r.truncated, true)
})
