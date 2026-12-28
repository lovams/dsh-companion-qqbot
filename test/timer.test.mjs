import test from 'node:test'
import assert from 'node:assert/strict'

import { createInterval } from '../lib/timer.js'

test('createInterval：优先使用宿主 timer 服务', () => {
  let called
  const service = {
    interval(callback, delay) {
      called = { callback, delay }
      return () => {}
    },
  }
  const ctx = { get: (key) => (key === 'timer' ? service : undefined) }
  const callback = () => {}
  const dispose = createInterval(ctx, callback, 1234)
  assert.equal(called.callback, callback)
  assert.equal(called.delay, 1234)
  assert.equal(typeof dispose, 'function')
})

test('createInterval：没有 timer 服务时回退到 Node setInterval 并在清理时清除', () => {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const handle = { id: 'fake-interval' }
  let scheduled
  let cleared
  globalThis.setInterval = (callback, delay) => {
    scheduled = { callback, delay }
    return handle
  }
  globalThis.clearInterval = (value) => {
    cleared = value
  }
  try {
    const ctx = { get: () => undefined }
    const callback = () => {}
    const dispose = createInterval(ctx, callback, 60000)
    assert.equal(scheduled.callback, callback)
    assert.equal(scheduled.delay, 60000)
    dispose()
    assert.equal(cleared, handle)
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
  }
})
