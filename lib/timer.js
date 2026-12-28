/**
 * 按需使用宿主的 disposal-aware timer 服务，并兼容没有 `timer` 服务的 profile。
 *
 * DSH 的 `timer` 是可选服务：并非所有 profile 都会加载
 * `@deepseek-ai/cordis-plugin-timer`。插件若把 `timer` 写进硬 `inject`，
 * 整个插件会停在 PENDING。这里通过 `ctx.get('timer')` 可选读取：
 * 有服务时用宿主定时器，没有时回退到 Node 的 setInterval。
 */
export function createInterval(ctx, callback, delay) {
  let timer
  try {
    timer = typeof ctx?.get === 'function' ? ctx.get('timer') : undefined
  } catch {
    timer = undefined
  }
  if (typeof timer?.interval === 'function') {
    return timer.interval(callback, delay)
  }
  const handle = setInterval(callback, delay)
  return () => clearInterval(handle)
}
