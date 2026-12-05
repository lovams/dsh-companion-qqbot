/**
 * 压缩包解包：有的接口会把音频打在 tar / zip / gzip 里（MiniMax 异步接口就是 tar），
 * 自定义厂商也可能返回归档。这里只验证「能找出音频」这一件事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  describePayload,
  extractAudio,
  looksLikeGzip,
  looksLikeTar,
  looksLikeZip,
  parseTar,
  parseZip,
  sniffAudio,
} from '../lib/archive.js'
import { buildTar, buildZip, gzip, mp3Bytes, wavBytes } from './support/archives.mjs'

const MP3 = mp3Bytes([9, 8, 7])
const TITLES = Buffer.from('[{"text":"你好","start":0,"end":1200}]')

test('魔数嗅探：认得出 mp3 / wav，认不出普通字节', () => {
  assert.equal(sniffAudio(MP3), 'mp3')
  assert.equal(sniffAudio(wavBytes()), 'wav')
  assert.equal(sniffAudio(Buffer.from('hello world')), undefined)
  assert.equal(sniffAudio(Buffer.alloc(2)), undefined)
})

test('tar：先按扩展名挑音频，跳过字幕与附加信息', () => {
  const tar = buildTar([
    { name: 'content-1.titles', data: TITLES },
    { name: 'content-1.mp3', data: MP3 },
    { name: 'content-1.extra', data: Buffer.from('{"audio_length":1200}') },
  ])
  assert.equal(looksLikeTar(tar), true)
  assert.equal(parseTar(tar).length, 3)
  const audio = extractAudio(tar)
  assert.ok(audio)
  assert.deepEqual(audio.buffer, MP3)
  assert.equal(audio.ext, 'mp3')
  assert.equal(audio.mime, 'audio/mpeg')
  assert.equal(audio.name, 'content-1.mp3')
})

test('tar：扩展名不认识时按魔数找', () => {
  const tar = buildTar([
    { name: 'a.txt', data: Buffer.from('not audio') },
    { name: 'b.bin', data: wavBytes([1]) },
  ])
  const audio = extractAudio(tar)
  assert.equal(audio?.ext, 'wav')
  assert.deepEqual(audio.buffer, wavBytes([1]))
})

test('zip：stored 与 deflate 都能取出音频', () => {
  const stored = buildZip([{ name: 'v.mp3', data: MP3, method: 0 }])
  assert.equal(looksLikeZip(stored), true)
  assert.equal(parseZip(stored).length, 1)
  assert.deepEqual(extractAudio(stored)?.buffer, MP3)

  const deflated = buildZip([
    { name: 'readme.json', data: Buffer.from('{"ok":true}') },
    { name: 'v.mp3', data: MP3, method: 8 },
  ])
  assert.deepEqual(extractAudio(deflated)?.buffer, MP3)
})

test('tar.gz：先解压再找音频', () => {
  const tar = buildTar([{ name: 'c.mp3', data: MP3 }])
  const gz = gzip(tar)
  assert.equal(looksLikeGzip(gz), true)
  assert.deepEqual(extractAudio(gz)?.buffer, MP3)
})

test('裸音频原样返回；乱七八糟的字节返回 undefined', () => {
  assert.deepEqual(extractAudio(MP3)?.buffer, MP3)
  assert.equal(extractAudio(Buffer.from('{"error":"bad key"}')), undefined)
  assert.equal(extractAudio(Buffer.alloc(0)), undefined)
  // 包了一层 zip 里再套 tar 也能找到
  const nested = buildZip([{ name: 'inner.bin', data: buildTar([{ name: 'x.mp3', data: MP3 }]) }])
  assert.deepEqual(extractAudio(nested)?.buffer, MP3)
})

test('报错摘要只给前 8 字节，不把整包内容写进日志', () => {
  const text = describePayload(Buffer.from('content-21291111441200914752'))
  assert.match(text, /前 8 字节 636f6e74656e742d/)
  assert.equal(text.includes('21291111441200914752'), false)
})