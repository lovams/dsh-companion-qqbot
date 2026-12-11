/**
 * 多用户身份解析：把「一条 DSH 会话」映射到「一个 QQ 对端」。
 *
 * 只读 qqbot 自己已经落盘的数据，不改它的代码，也不要求新版本：
 *
 * - `~/.dsh-qqbot/model-prefs.json`（或 `QQBOT_DATA_DIR` 指定的目录）里
 *   `sessionIds` 是 `qqbot:<appId>:<c2c|group>:<peerId>` → `session-<uuid>` 的映射。
 *   qqbot 在创建/恢复会话时、第一条消息进入 agent 之前就会写它
 *   （`SessionManager.openSession` → `persistSessionId`），所以提示词组装时读得到。
 *   c2c 的 peerId 是 QQ 用户 openid；group 的 peerId 是群 openid。
 * - `members-<sha256(appId)>.json` 只用来给设置页显示昵称，读不到就退化成 openid 前 8 位。
 *
 * 任何一步失败都只是「这个会话没有用户身份」：调用方回落到本机桶，行为与
 * 0.4.0 之前一致，不会因为 QQ 插件缺失/升级而崩。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { LOCAL_USER_KEY, normalizeUserKey } from './buckets.js'

/** qqbot 的 sessionKey 形态：`qqbot:<appId>:<c2c|group>:<peerId>`。 */
const QQ_SESSION_KEY_RE = /^qqbot:([^:\s]+):(c2c|group):(.+)$/

/** 读 prefs 失败后的重试间隔：不要让一次短暂 EACCES/EMFILE 粘住整个进程。 */
const PREF_READ_RETRY_MS = 2000

/** 解析 qqbot sessionKey；不是这个形态就返回 undefined。 */
export function parseQqSessionKey(key) {
  const match = QQ_SESSION_KEY_RE.exec(String(key ?? '').trim())
  if (!match) return undefined
  const peerId = match[3].trim()
  if (!peerId) return undefined
  return { appId: match[1], scope: match[2], peerId, key: String(key).trim() }
}

/** 由 qqbot sessionKey 得到稳定的用户键。 */
export function userKeyFromSessionKey(key) {
  const parsed = parseQqSessionKey(key)
  return parsed ? `qqbot:${parsed.appId}:${parsed.scope}:${parsed.peerId}` : undefined
}

/** 用户键是否来自 qqbot。 */
export function isQqUserKey(userKey) {
  return Boolean(parseQqSessionKey(userKey))
}

function expandHome(target, home) {
  const text = String(target ?? '').trim()
  if (text === '~') return home
  if (text.startsWith('~/')) return path.join(home, text.slice(2))
  return text
}

/**
 * qqbot 数据目录：显式配置 > `QQBOT_DATA_DIR` > `~/.dsh-qqbot`。
 *
 * 与 qqbot `lib/shared/dirs.js` 的 `resolvePluginHome` 同语义，这样用
 * `QQBOT_DATA_DIR` 跑隔离实例时，本插件读的也是同一个 prefs。
 */
export function resolveQqbotDataDir({ config = {}, env = process.env, home = os.homedir() } = {}) {
  const isolation = config?.userIsolation === false ? {} : config?.userIsolation ?? {}
  const configured = isolation?.dataDir ?? config?.qqbotDataDir
  const text = typeof configured === 'string' ? expandHome(configured, home) : ''
  if (text) return path.resolve(text)
  const fromEnv = typeof env?.QQBOT_DATA_DIR === 'string' ? expandHome(env.QQBOT_DATA_DIR, home) : ''
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(home, '.dsh-qqbot')
}

/** 是否启用多用户隔离（默认启用；显式 false 时全部回落到本机桶）。 */
export function isolationEnabled(config = {}) {
  if (config?.userIsolation === false) return false
  if (config?.userIsolation?.enabled === false) return false
  return true
}

function shortId(id, length = 8) {
  const text = String(id ?? '')
  return text.length <= length ? text : `${text.slice(0, length)}…`
}

function statStamp(stat) {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino ?? 0}`
}

function readStamp(file) {
  try {
    return statStamp(fs.statSync(file))
  } catch {
    return ''
  }
}

function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * 创建身份解析器。
 *
 * @param {object} [options]
 * @param {object} [options.config] 插件 config（读取 userIsolation / qqbotDataDir）
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.home] 家目录（测试可注入）
 * @param {object} [options.logger]
 * @param {string} [options.prefsPath] 直接指定 prefs 路径（测试用，压过 dataDir 推导）
 * @param {string} [options.dataDir] 直接指定 qqbot 数据目录（测试用）
 */
export function createUserResolver({
  config = {},
  env = process.env,
  home = os.homedir(),
  logger = undefined,
  prefsPath = undefined,
  dataDir = undefined,
  now = Date.now,
} = {}) {
  const enabled = isolationEnabled(config)
  const qqDataDir = dataDir ? path.resolve(expandHome(dataDir, home)) : resolveQqbotDataDir({ config, env, home })
  const prefsFile = prefsPath ?? path.join(qqDataDir, 'model-prefs.json')

  let prefsCache = {
    stamp: null,
    failedAt: 0,
    value: { available: false, users: [], bySession: new Map(), error: '' },
  }
  let prefsReadAt = 0
  const membersCache = new Map()

  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  const emptyPrefs = (error = '') => ({
    available: false,
    users: [],
    bySession: new Map(),
    error,
  })

  /** 读 prefs（按 inode+mtime+size 缓存；文件不存在时缓存负结果）。 */
  const loadPrefs = () => {
    const stamp = readStamp(prefsFile)
    if (stamp && stamp === prefsCache.stamp) {
      // 解析失败的结果只粘 2 秒：权限恢复 / 半截文件写完后能自愈。
      if (!prefsCache.failedAt || now() - prefsCache.failedAt < PREF_READ_RETRY_MS) {
        return prefsCache.value
      }
    }
    if (!stamp) {
      prefsCache = { stamp: '', failedAt: 0, value: emptyPrefs() }
      prefsReadAt = now()
      return prefsCache.value
    }
    const result = readJson(prefsFile)
    if (!result.ok) {
      prefsCache = { stamp, failedAt: now(), value: emptyPrefs(result.error) }
      log('warn', `读取 qqbot 会话映射失败（${prefsFile}）：${result.error}`)
      return prefsCache.value
    }
    const value = buildPrefsIndex(result.value)
    prefsCache = { stamp, failedAt: 0, value }
    prefsReadAt = now()
    return value
  }

  const buildPrefsIndex = (raw) => {
    const data = asObject(raw)
    const bySession = new Map()
    const users = new Map()
    const register = (sessionKey) => {
      const parsed = parseQqSessionKey(sessionKey)
      if (!parsed) return
      const userKey = `qqbot:${parsed.appId}:${parsed.scope}:${parsed.peerId}`
      if (!users.has(userKey)) users.set(userKey, { ...parsed, userKey, sessionIds: [] })
      return users.get(userKey)
    }
    for (const [sessionKey, sessionId] of Object.entries(asObject(data.sessionIds))) {
      const user = register(sessionKey)
      if (!user) continue
      const id = String(sessionId ?? '').trim()
      if (!id) continue
      bySession.set(id, user.userKey)
      if (!user.sessionIds.includes(id)) user.sessionIds.push(id)
    }
    for (const field of ['overrides', 'presets']) {
      for (const sessionKey of Object.keys(asObject(data[field]))) register(sessionKey)
    }
    return { available: true, users: [...users.values()], bySession, error: '' }
  }

  /** 读成员昵称（只用于展示；失败返回空表）。 */
  const loadMembers = (appId) => {
    const id = String(appId ?? '')
    if (!id) return {}
    const hash = crypto.createHash('sha256').update(id).digest('hex')
    const file = path.join(qqDataDir, `members-${hash}.json`)
    const stamp = readStamp(file)
    if (!stamp) {
      membersCache.set(file, { stamp: '', profiles: {} })
      return {}
    }
    const cached = membersCache.get(file)
    if (cached && cached.stamp === stamp) return cached.profiles
    const result = readJson(file)
    const profiles = {}
    if (result.ok) {
      for (const [openid, profile] of Object.entries(asObject(asObject(result.value).profiles))) {
        const nickname = String(asObject(profile).nickname ?? '').trim()
        if (openid && nickname) profiles[openid] = nickname
      }
    }
    membersCache.set(file, { stamp, profiles })
    return profiles
  }

  const describeUser = (userKey) => {
    const key = normalizeUserKey(userKey)
    if (key === LOCAL_USER_KEY) {
      return {
        userKey: LOCAL_USER_KEY,
        scope: 'local',
        appId: '',
        peerId: '',
        nickname: '',
        label: '本机 / 未识别',
        shortId: '',
      }
    }
    const parsed = parseQqSessionKey(key)
    if (!parsed) {
      return { userKey: key, scope: 'unknown', appId: '', peerId: '', nickname: '', label: key, shortId: '' }
    }
    const nickname = loadMembers(parsed.appId)[parsed.peerId] ?? ''
    const prefix = parsed.scope === 'group' ? 'QQ 群' : 'QQ 用户'
    const label = nickname ? `${prefix} · ${nickname}` : `${prefix} · ${shortId(parsed.peerId)}`
    return {
      userKey: key,
      scope: parsed.scope,
      appId: parsed.appId,
      peerId: parsed.peerId,
      nickname,
      label,
      shortId: shortId(parsed.peerId),
    }
  }

  return {
    enabled,
    dataDir: qqDataDir,
    prefsFile,
    /** prefs 是否可读（qqbot 是否已经跑过并留下会话映射）。 */
    get available() {
      return enabled && loadPrefs().available
    },
    /** 最近一次读取 prefs 的时间（调试用）。 */
    get readAt() {
      return prefsReadAt
    },
    /** 会话 id → 用户键；解析不到返回 undefined。 */
    resolveSessionUser(sessionId) {
      if (!enabled) return undefined
      const id = String(sessionId ?? '').trim()
      if (!id) return undefined
      return loadPrefs().bySession.get(id)
    },
    /** 已知的 QQ 对端（不含本机）。 */
    listUsers() {
      if (!enabled) return []
      const prefs = loadPrefs()
      return prefs.users
        .map((user) => {
          const view = describeUser(user.userKey)
          return { ...view, sessionIds: [...user.sessionIds] }
        })
        .sort((a, b) => (a.scope === b.scope ? a.peerId.localeCompare(b.peerId) : a.scope.localeCompare(b.scope)))
    },
    describeUser,
    /** 强制丢弃缓存（测试 / 排查用）。 */
    invalidate() {
      prefsCache = { stamp: null, failedAt: 0, value: emptyPrefs() }
      membersCache.clear()
    },
  }
}
