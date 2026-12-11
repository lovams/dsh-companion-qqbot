/**
 * 从「单用户」升级到「多用户隔离」的一次性迁移。
 *
 * 0.4.0 之前的 `states` / `memories` / `logs` 只有人设卡一个维度，同一个 DSH
 * 里所有 QQ 对端共用一份。升级后这些裸卡片键属于「本机」桶（`local`），
 * 仍然可用；同时把存量数据复制给「最近活跃的那位 QQ 用户」，让最常用的人
 * 升级后还接得上原来的好感与记忆。
 *
 * 只复制、不搬移：`local` 桶原样保留，避免迁移判断失误时丢数据；设置页可以
 * 手动删除。复制是幂等的（目标为空才写），重复运行不会叠加。
 *
 * 另一个职责：给旧会话记录补 `userKey`。qqbot 的映射文件可能在本插件启动后
 * 才出现（第一次收到 QQ 消息时），所以迁移会在每次 tick 里重试，直到成功。
 */
import { bucketKey, isLocalBucketKey, LOCAL_USER_KEY, parseBucketKey } from './buckets.js'

function sessionUserKey(record) {
  const value = String(record?.userKey ?? '').trim()
  return value || LOCAL_USER_KEY
}

/**
 * @param {object} options
 * @param {object} options.store createStore() 句柄
 * @param {object} options.resolver createUserResolver() 句柄
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @returns {Promise<{changed: boolean, assignedTo: string, sessions: number, copied: string[]}>}
 */
export async function migrateLegacyUsers({ store, resolver, logger, now = Date.now }) {
  const outcome = { changed: false, assignedTo: '', sessions: 0, copied: [] }
  if (!resolver || resolver.enabled === false) return outcome
  const snapshot = store.read()
  const meta = snapshot?.meta?.userIsolation ?? {}
  if (meta.assignedAt && meta.assignedTo) {
    // 已经分配过；只补会话身份（/new、新增用户仍需要）。
    return backfillSessions({ store, resolver, now })
  }
  const users = typeof resolver.listUsers === 'function' ? resolver.listUsers() : []
  if (!resolver.available) return outcome

  // 先补会话身份，再挑「最近活跃的已映射用户」。
  const backfilled = await backfillSessions({ store, resolver, now })
  outcome.changed = backfilled.changed
  outcome.sessions = backfilled.sessions
  if (!users.length) return outcome

  const latest = store.read()
  const rank = new Map()
  for (const record of Object.values(latest?.sessions ?? {})) {
    const userKey = sessionUserKey(record)
    if (userKey === LOCAL_USER_KEY) continue
    const at = Number(record?.lastMessageAt) || 0
    rank.set(userKey, Math.max(rank.get(userKey) ?? 0, at))
  }
  // 群是「多人受众」：把本机（桌面端 / 未识别）的旧记忆灌进群桶，等于让群里
  // 所有人都能看到某个人的私密内容。自动迁移只考虑私聊用户；群桶默认留空，
  // 需要的话由用户在群里重新聊出来。
  const mapped = users.filter((user) => user.scope !== 'group').map((user) => user.userKey)
  let primary = ''
  if (mapped.length === 1) primary = mapped[0]
  else {
    // 多个私聊用户时必须要有「谁更活跃」的证据（lastMessageAt > 0）；
    // 没有证据就保持未分配，避免按字典序把旧数据给错人。
    let best = 0
    for (const userKey of mapped) {
      const at = rank.get(userKey) ?? 0
      if (at > best) {
        best = at
        primary = userKey
      }
    }
  }
  if (!primary) return outcome

  await store.mutate((current) => {
    const isolation = current.meta?.userIsolation ?? {}
    if (isolation.assignedAt && isolation.assignedTo) return current
    const copied = []
    const copyBucket = (mapName, legacyKey) => {
      if (!isLocalBucketKey(legacyKey)) return
      const source = current[mapName]?.[legacyKey]
      if (source === undefined) return
      const { cardId } = parseBucketKey(legacyKey)
      const target = bucketKey(primary, cardId)
      if (target === legacyKey) return
      const existing = current[mapName]?.[target]
      const targetEmpty =
        existing === undefined ||
        (Array.isArray(existing) && existing.length === 0) ||
        (mapName === 'states' && existing === null)
      if (!targetEmpty) return
      current[mapName][target] = JSON.parse(JSON.stringify(source))
      copied.push(`${mapName}:${legacyKey}→${target}`)
    }
    for (const key of Object.keys(current.states ?? {})) copyBucket('states', key)
    for (const key of Object.keys(current.memories ?? {})) copyBucket('memories', key)
    for (const key of Object.keys(current.logs ?? {})) copyBucket('logs', key)
    // reviews 不复制：那是「本机桶」的复盘进度/失败退避/历史统计，
    // 复制过去既会带错统计，也可能让目标用户白等几小时才轮到首次复盘。
    current.meta.userIsolation = {
      assignedTo: primary,
      assignedAt: now(),
      at: now(),
    }
    outcome.assignedTo = primary
    outcome.copied = copied
    outcome.changed = true
    return current
  })
  if (outcome.assignedTo) {
    try {
      logger?.info?.(
        `companion-mode: 已把旧版共享数据复制给最近活跃的用户（${outcome.assignedTo}，${outcome.copied.length} 个桶）`,
      )
    } catch {}
  }
  return outcome
}

/** 给会话记录补 userKey（解析不到就保持原值）。 */
async function backfillSessions({ store, resolver, now }) {
  const snapshot = store.read()
  const updates = []
  for (const record of Object.values(snapshot?.sessions ?? {})) {
    const resolved = resolver.resolveSessionUser?.(record.sessionId)
    if (!resolved) continue
    if (String(record.userKey ?? '') === resolved) continue
    updates.push([record.sessionId, resolved])
  }
  if (updates.length === 0) return { changed: false, assignedTo: '', sessions: 0, copied: [] }
  await store.mutate((current) => {
    for (const [sessionId, userKey] of updates) {
      const record = current.sessions?.[sessionId]
      if (record) record.userKey = userKey
    }
    return current
  })
  return { changed: true, assignedTo: '', sessions: updates.length, copied: [] }
}
