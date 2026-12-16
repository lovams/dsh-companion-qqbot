import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { AUDIO_REFS_FILE, createStore, STORE_FILE } from '../lib/store.js'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-audio-'))
  return { dir, store: createStore({ dir }) }
}

function ref(data = 'QUFB') {
  return {
    shared: { name: 'ref.wav', mime: 'audio/wav', data, bytes: 3, updatedAt: 1 },
  }
}

test('参考音频写入独立文件，不重写 store.json', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => snapshot)
  const storeFile = path.join(dir, STORE_FILE)
  const audioFile = path.join(dir, AUDIO_REFS_FILE)
  const before = fs.readFileSync(storeFile, 'utf8')

  store.writeAudioRefs(ref('QUFB'))

  assert.equal(fs.readFileSync(storeFile, 'utf8'), before, '上传参考音频不应触碰完整快照')
  assert.equal(JSON.parse(fs.readFileSync(audioFile, 'utf8')).shared.data, 'QUFB')
  assert.equal(store.read().audioRefs.shared.name, 'ref.wav')
  assert.equal(createStore({ dir }).read().audioRefs.shared.data, 'QUFB')
})

test('清除参考音频只清空独立文件，另一实例立即读到空对象', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => snapshot)
  store.writeAudioRefs(ref())
  const reader = createStore({ dir })
  assert.equal(reader.read().audioRefs.shared.data, 'QUFB')

  store.writeAudioRefs({})
  assert.deepEqual(store.read().audioRefs, {})
  assert.deepEqual(reader.read().audioRefs, {})
  assert.deepEqual(createStore({ dir }).read().audioRefs, {})
})

test('旧版内联 audioRefs 仍可读，并在下一次完整写入时迁移', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-audio-legacy-'))
  const legacy = {
    version: 3,
    ui: { voice: { enabled: true, mode: 'clone', script: 'mimo2.5tts-clone' } },
    audioRefs: ref('TEGACY'),
    meta: { createdAt: 1, updatedAt: 1, userIsolation: { assignedTo: '', assignedAt: 0, at: 0 } },
  }
  fs.writeFileSync(path.join(dir, STORE_FILE), JSON.stringify(legacy), 'utf8')
  const store = createStore({ dir })
  assert.equal(store.read().audioRefs.shared.data, 'TEGACY')
  assert.equal(store.needsPersist(), true, '旧音频需要一次写入迁移')

  await store.mutate((snapshot) => snapshot)
  const audioFile = path.join(dir, AUDIO_REFS_FILE)
  assert.equal(JSON.parse(fs.readFileSync(audioFile, 'utf8')).shared.data, 'TEGACY')
  const core = JSON.parse(fs.readFileSync(path.join(dir, STORE_FILE), 'utf8'))
  assert.equal('audioRefs' in core, false, '迁移后完整快照不再携带参考音频')
  assert.equal(store.needsPersist(), false)
  assert.equal(createStore({ dir }).read().audioRefs.shared.data, 'TEGACY')
})

test('通过通用 mutate 原地修改或整体替换 audioRefs 也会被持久化', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => {
    snapshot.audioRefs = ref('QUFB')
    return snapshot
  })
  await store.mutate((snapshot) => {
    snapshot.audioRefs.shared.data = 'UkVG'
    return snapshot
  })
  const reader = createStore({ dir })
  assert.equal(reader.read().audioRefs.shared.data, 'UkVG')
  const core = JSON.parse(fs.readFileSync(path.join(dir, STORE_FILE), 'utf8'))
  assert.equal('audioRefs' in core, false)
})

test('旧数据清空参考音频时，会同时清掉 store.json 里的内联副本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-audio-clear-legacy-'))
  const legacy = {
    version: 3,
    audioRefs: ref('TEGACY'),
    meta: { createdAt: 1, updatedAt: 1, userIsolation: { assignedTo: '', assignedAt: 0, at: 0 } },
  }
  fs.writeFileSync(path.join(dir, STORE_FILE), JSON.stringify(legacy), 'utf8')
  const store = createStore({ dir })
  assert.equal(store.read().audioRefs.shared.data, 'TEGACY')

  store.writeAudioRefs({})

  assert.deepEqual(store.read().audioRefs, {})
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, AUDIO_REFS_FILE), 'utf8')).shared, undefined)
  const core = JSON.parse(fs.readFileSync(path.join(dir, STORE_FILE), 'utf8'))
  assert.equal('audioRefs' in core, false, '清空后旧的 base64 不能继续留在 store.json 里')
  assert.equal(store.needsPersist(), false)
})
