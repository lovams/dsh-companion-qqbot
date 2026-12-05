/**
 * 设置页 HTTP 桥。
 *
 * 客户端（浏览器）与宿主同源，走 `/api/companion-mode/*`：
 *   POST /state   读取全部设置数据
 *   POST /action  统一动作入口
 *   POST /upload  上传参考音频（base64）
 *   GET  /audio   试听/回放已合成的音频文件
 *
 * 鉴权跟宿主一致：`connection.requestRejection()` 说不行就不行；服务不可用时
 * 直接 503（fail closed），并拒绝跨站请求。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  AFFECTION_TIER_KEYS,
  AFFECTION_VALUES,
  CARDS_MAX,
  DEFAULT_CARD_ID,
  DEFAULT_CARD_NAME,
  EMOTION_VALUES,
  LOGS_VIEW_MAX,
  MEMORY_TEXT_MAX,
  PRIVACY_NOTE,
  SILENCE_SCORE_MAX,
  TIER_TEXT_MAX,
} from './defaults.js'
import { listMemories } from './memory.js'
import { activeBucketId } from './prompt.js'
import { silenceNudgeProbability, silenceScore } from './silence.js'
import { stickerView } from './sticker.js'
import {
  affectionLabel,
  applyAffectionDelta,
  applyEmotionDelta,
  clearBroken,
  currentEmotionText,
  currentTierText,
  emotionLabel,
  ensureDailyEmotion,
  initialState,
  normalizeInvariant,
  resetTierTexts,
  setTierTexts,
  tierTexts,
} from './state.js'
import { DEFAULT_TONE_ID, isToneId, toneOptions } from './tones.js'
import {
  findVendor,
  isVendorScriptId,
  keyChain,
  KEY_REFS,
  REF_AUDIO_FORMATS,
  SCRIPTS,
  scriptSupportsTone,
  scriptsForMode,
  validateRefAudio,
  vendorKeyRef,
  vendorScriptId,
} from './tts.js'
import { compileVendorTemplate, VENDOR_JSON_MAX, VENDOR_TEMPLATE_EXAMPLE, VENDORS_MAX, vendorLabel } from './vendor.js'
import { excerpt, formatTime, makeId, localDayKey } from './util.js'

export const BRIDGE_PREFIX = '/api/companion-mode'
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024

/** 分析日志里关系明牌的中文短标签。 */
const RELATIONSHIP_LABELS = Object.freeze({
  none: '',
  confessed: '表白/确认',
  passionate: '热恋',
})

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

async function readJsonBody(req, limit = MAX_JSON_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk
    size += buffer.length
    if (size > limit) return undefined
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function parseAuthority(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    return { hostname: url.hostname, host: url.host }
  } catch {
    return null
  }
}

/** 同源校验（与宿主 /api 围栏同思路）。 */
export function isBridgeRequestAllowed(request) {
  const host = request.headers?.host
  if (typeof host !== 'string') return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === null) return false
  if (request.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers?.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== hostUrl.host) return false
    } catch {
      return false
    }
  }
  if (isLoopbackHostname(hostUrl.hostname)) {
    const remote = request.socket?.remoteAddress
    return remote === undefined || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  }
  const localAddress = request.socket?.localAddress
  if (typeof localAddress === 'string' && localAddress !== '0.0.0.0' && localAddress !== '::') {
    if (localAddress === hostUrl.hostname) return true
  }
  return false
}

/** 宿主连接服务的裁决；不可用时 fail closed。 */
export function bridgeAuthRejection(request, connection) {
  if (!connection) return 503
  const reject = connection.requestRejection
  if (typeof reject !== 'function') return 503
  try {
    return reject.call(connection, request) ?? undefined
  } catch {
    return 503
  }
}

/**
 * 创建桥。
 * @returns {{routes: Array<{kind:'exact', path:string, handler:Function}>, state: Function, action: Function}}
 */
export function createBridge({
  store,
  dir,
  credentials,
  engine = undefined,
  now = Date.now,
  random = Math.random,
  connection = () => undefined,
  logger = undefined,
} = {}) {
  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  const ok = (value) => ({ ok: true, value })
  const fail = (code, message) => ({ ok: false, code, message })

  const readKeyStatus = async () => {
    const status = {}
    const snapshot = store.read()
    const scriptIds = [
      ...SCRIPTS.map((script) => script.id),
      ...snapshot.ui.voice.vendors.map((vendor) => vendorScriptId(vendor.id)),
    ]
    for (const scriptId of scriptIds) {
      let configured = false
      for (const ref of keyChain(scriptId)) {
        try {
          const info = await credentials?.describe?.(ref)
          if (info?.configured === true) {
            configured = true
            break
          }
        } catch {}
      }
      status[scriptId] = configured
    }
    return status
  }

  const bucketState = (snapshot, bucketId) => normalizeInvariant(snapshot.states?.[bucketId] ?? initialState(now(), random))

  const buildBuckets = (snapshot) => {
    const buckets = []
    const push = (id, name, isDefault) => {
      const state = bucketState(snapshot, id)
      const tiers = tierTexts(state)
      const memories = listMemories(snapshot, id)
      const logs = (snapshot.logs?.[id] ?? []).slice(-LOGS_VIEW_MAX).reverse()
      buckets.push({
        id,
        name,
        isDefault,
        isActive: isDefault ? snapshot.ui.activeCardId === null : snapshot.ui.activeCardId === id,
        state: {
          affection: state.affection,
          affectionLabel: affectionLabel(state.affection),
          tierText: currentTierText(state),
          broken: state.broken === true,
          emotion: state.emotion,
          emotionLabel: emotionLabel(state.emotion),
          emotionText: currentEmotionText(state),
          dayKey: state.dayKey,
          today: localDayKey(now()),
          lastAnalysisAt: state.lastAnalysisAt,
          lastAnalysisAtText: formatTime(state.lastAnalysisAt),
          lastAnalysisReason: state.lastAnalysisReason,
        },
        tiers,
        memories: memories.map((entry) => ({
          id: entry.id,
          content: entry.content,
          createdAt: entry.createdAt,
          createdAtText: formatTime(entry.createdAt),
        })),
        logs: logs.map((entry) => ({
          at: entry.at,
          atText: formatTime(entry.at),
          reason: entry.reason,
          relationship: entry.relationship,
          relationshipLabel: RELATIONSHIP_LABELS[entry.relationship] ?? '',
          before: entry.before,
          after: entry.after,
          memoryAdded: entry.memoryAdded,
          ok: entry.ok !== false,
          summary: `${entry.before.affection}→${entry.after.affection} / ${entry.before.emotion}→${entry.after.emotion}${
            entry.before.broken !== entry.after.broken ? ` / 破裂 ${entry.before.broken ? '有' : '无'}→${entry.after.broken ? '有' : '无'}` : ''
          }${entry.relationship && entry.relationship !== 'none' ? ` / ${RELATIONSHIP_LABELS[entry.relationship]}` : ''}`,
        })),
      })
    }
    for (const card of snapshot.cards) push(card.id, card.name, false)
    push(DEFAULT_CARD_ID, DEFAULT_CARD_NAME, true)
    return buckets
  }

  const buildState = async () => {
    const snapshot = store.read()
    const keys = await readKeyStatus()
    const voice = snapshot.ui.voice
    // 沉默开关的「当前倾向」：跟着正在生效的数据桶走。
    const silenceBucketId = activeBucketId(snapshot)
    const silenceState = bucketState(snapshot, silenceBucketId)
    const silenceDigits = silenceScore(silenceState)
    const silenceProbability = silenceNudgeProbability(silenceState)
    const silenceBucketName = snapshot.cards.find((card) => card.id === silenceBucketId)?.name ?? DEFAULT_CARD_NAME
    // 参考音频是「一个声音样本」，不分厂商：共享槽 + 旧版按厂商的条目都认。
    const pool = snapshot.audioRefs ?? {}
    const sharedRef =
      pool.shared ?? Object.values(pool).find((entry) => entry?.data)
    const refAudio = sharedRef
      ? { name: sharedRef.name, bytes: sharedRef.bytes, updatedAtText: formatTime(sharedRef.updatedAt) }
      : undefined
    // 自定义厂商每家一个脚本（`vendor:<id>`），与内置脚本同形，设置页直接复用下拉框。
    const vendors = voice.vendors.map((vendor, index) => ({
      id: vendor.id,
      scriptId: vendorScriptId(vendor.id),
      label: vendorLabel(vendor, index),
      json: vendor.json,
      voiceName: vendor.voiceName,
      updatedAtText: formatTime(vendor.updatedAt),
      hasKey: keys[vendorScriptId(vendor.id)] === true,
    }))
    const scriptViews = [
      ...SCRIPTS.map((script) => ({
        id: script.id,
        vendor: script.vendor,
        protocol: script.protocol,
        label: script.label,
        hint: script.hint,
        modes: script.modes,
        needsRefAudio: script.needsRefAudio,
        supportsInstruction: script.supportsInstruction !== false,
        supportsTone: scriptSupportsTone(script),
        refFormats: script.refFormats ?? REF_AUDIO_FORMATS,
        defaultEndpoint: script.defaultEndpoint,
        defaultModel: script.defaultModel,
        voiceExample: script.voiceExample,
        voiceDocs: script.voiceDocs,
        endpoint: voice.endpointOverrides?.[script.id] || script.defaultEndpoint,
        hasKey: keys[script.id] === true,
        keyRef: KEY_REFS[script.id],
        keyFallbacks: keyChain(script.id).slice(1),
      })),
      ...vendors.map((vendor) => ({
        id: vendor.scriptId,
        vendor: 'custom',
        protocol: 'vendor',
        vendorId: vendor.id,
        label: vendor.label,
        hint: '自定义厂商：音色与 API-KEY 都可以留空，其余照官方文档粘进 JSON。',
        modes: ['default'],
        needsRefAudio: false,
        supportsInstruction: true,
        supportsTone: true,
        refFormats: REF_AUDIO_FORMATS,
        defaultEndpoint: '',
        defaultModel: '',
        voiceExample: '留空 = 用 JSON 里写死的音色',
        endpoint: '',
        hasKey: vendor.hasKey,
        keyRef: keyChain(vendor.scriptId)[0],
        keyFallbacks: keyChain(vendor.scriptId).slice(1),
      })),
    ]
    return ok({
      dataDir: dir,
      cards: snapshot.cards.map((card) => ({
        id: card.id,
        name: card.name,
        body: card.body,
        createdAtText: formatTime(card.createdAt),
        bodyExcerpt: excerpt(card.body, 60),
      })),
      cardsMax: CARDS_MAX,
      activeCardId: snapshot.ui.activeCardId,
      buckets: buildBuckets(snapshot),
      analysis: {
        enabled: snapshot.ui.analysis.enabled !== false,
        model: snapshot.ui.analysis.model,
        privacyNote: PRIVACY_NOTE,
      },
      reply: {
        silenceEnabled: snapshot.ui.reply.silenceEnabled !== false,
        threshold: SILENCE_SCORE_MAX,
        activeBucket: {
          id: silenceBucketId,
          name: silenceBucketName,
          affection: silenceDigits.affection,
          affectionLabel: affectionLabel(silenceDigits.affection),
          emotion: silenceDigits.emotion,
          emotionLabel: emotionLabel(silenceDigits.emotion),
          score: silenceDigits.score,
          escalated: silenceDigits.score <= SILENCE_SCORE_MAX,
          probabilityPct: Math.round(silenceProbability * 100),
        },
      },
      sticker: stickerView(snapshot.ui.sticker),
      voice: {
        enabled: voice.enabled,
        mode: voice.mode,
        script: voice.script,
        voiceName: voice.voiceName,
        toneDefault: voice.toneDefault ?? DEFAULT_TONE_ID,
        tones: toneOptions(),
        endpointOverrides: voice.endpointOverrides,
        vendors,
        vendorsMax: VENDORS_MAX,
        vendorJsonMax: VENDOR_JSON_MAX,
        vendorExample: VENDOR_TEMPLATE_EXAMPLE,
        scripts: scriptViews,
        scriptsForMode: {
          default: [...scriptsForMode('default').map((script) => script.id), ...vendors.map((vendor) => vendor.scriptId)],
          clone: scriptsForMode('clone').map((script) => script.id),
        },
        refAudio,
        refAudioFormats: REF_AUDIO_FORMATS,
      },
      affectionValues: AFFECTION_VALUES,
      emotionValues: EMOTION_VALUES,
      memoryTextMax: MEMORY_TEXT_MAX,
      tierTextMax: TIER_TEXT_MAX,
    })
  }

  const findCard = (snapshot, id) => snapshot.cards.find((card) => card.id === id)

  /** 目录存在性判断（桥接里同步做，错误由调用方转成可读提示）。 */
  const isDirectory = (target) => {
    try {
      return fs.statSync(target).isDirectory()
    } catch {
      return false
    }
  }

  const touchBucket = (snapshot, bucketId, mutate) => {
    const state = normalizeInvariant(snapshot.states?.[bucketId] ?? initialState(now(), random))
    const next = mutate(state) ?? state
    snapshot.states[bucketId] = normalizeInvariant({ ...next, updatedAt: now() })
    return snapshot
  }

  /** 脚本 id → 写入凭据中心的 ref（自定义厂商按 id 动态生成）。 */
  const resolveKeyRef = (scriptId) => {
    const id = String(scriptId ?? '')
    if (isVendorScriptId(id)) {
      const snapshot = store.read()
      return findVendor(snapshot.ui.voice, id) ? keyChain(id)[0] : undefined
    }
    return SCRIPTS.some((script) => script.id === id) ? keyChain(id)[0] : undefined
  }

  const actions = {
    /** 空操作：客户端用它把一次已经完成的请求结果并入统一的错误提示与刷新流程。 */
    async noop() {
      return ok({})
    },

    async 'card.create'(payload) {
      const name = String(payload?.name ?? '').trim()
      const body = String(payload?.body ?? '').trim()
      if (!name) return fail('invalid-name', '人设卡名称不能为空')
      if (name.length > 40) return fail('invalid-name', '人设卡名称最多 40 个字符')
      if (body.length > 4000) return fail('invalid-body', '人设卡正文最多 4000 个字符')
      if (store.read().cards.length >= CARDS_MAX) return fail('cards-limit', `最多只能有 ${CARDS_MAX} 张人设卡`)
      await store.mutate((snapshot) => {
        if (snapshot.cards.length >= CARDS_MAX) return snapshot
        const base = makeId('card', random, now)
        let id = base
        let attempt = 0
        while (snapshot.cards.some((entry) => entry.id === id)) {
          attempt += 1
          id = `${base}_${attempt}`
        }
        const card = {
          id,
          name,
          body,
          createdAt: now(),
          updatedAt: now(),
        }
        snapshot.cards.push(card)
        snapshot.states[card.id] = initialState(now(), random)
        snapshot.memories[card.id] = []
        snapshot.logs[card.id] = []
        return snapshot
      })
      return ok({ created: true })
    },

    async 'card.update'(payload) {
      const id = String(payload?.id ?? '')
      if (!findCard(store.read(), id)) return fail('card-not-found', '人设卡不存在')
      const name = payload?.name === undefined ? undefined : String(payload.name).trim()
      const body = payload?.body === undefined ? undefined : String(payload.body)
      if (name !== undefined && !name) return fail('invalid-name', '人设卡名称不能为空')
      if (name !== undefined && name.length > 40) return fail('invalid-name', '人设卡名称最多 40 个字符')
      if (body !== undefined && body.length > 4000) return fail('invalid-body', '人设卡正文最多 4000 个字符')
      await store.mutate((snapshot) => {
        const card = snapshot.cards.find((entry) => entry.id === id)
        if (!card) return snapshot
        if (name !== undefined) card.name = name
        if (body !== undefined) card.body = body
        card.updatedAt = now()
        return snapshot
      })
      return ok({ updated: true })
    },

    async 'card.delete'(payload) {
      const id = String(payload?.id ?? '')
      if (!findCard(store.read(), id)) return fail('card-not-found', '人设卡不存在')
      await store.mutate((snapshot) => {
        snapshot.cards = snapshot.cards.filter((card) => card.id !== id)
        delete snapshot.states[id]
        delete snapshot.memories[id]
        delete snapshot.logs[id]
        if (snapshot.ui.activeCardId === id) snapshot.ui.activeCardId = null
        for (const record of Object.values(snapshot.sessions)) {
          if (record.cardId === id) record.cardId = DEFAULT_CARD_ID
        }
        return snapshot
      })
      log('info', `已删除人设卡 ${id}（连带状态与记忆）`)
      return ok({ deleted: true })
    },

    async 'card.enable'(payload) {
      const id = payload?.id === null || payload?.id === undefined || payload?.id === '' ? null : String(payload.id)
      if (id !== null && !findCard(store.read(), id)) return fail('card-not-found', '人设卡不存在')
      await store.mutate((snapshot) => {
        snapshot.ui.activeCardId = id
        const bucketId = id ?? DEFAULT_CARD_ID
        snapshot.states[bucketId] = ensureDailyEmotion(
          snapshot.states[bucketId] ?? initialState(now(), random),
          now(),
          random,
        ).state
        return snapshot
      })
      return ok({ activeCardId: id })
    },

    async 'state.affection'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      const delta = Number(payload?.delta)
      if (![-1, 1].includes(delta)) return fail('invalid-delta', '好感变化只能是 +1 或 -1')
      let note = ''
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => {
          // 设置页手动 +1 是运营手段：可以直接越过 3 档进到 4/5，不受对话上限约束。
          const result = applyAffectionDelta(state, delta, now(), { manual: true })
          note = result.note
          return result.state
        })
        return snapshot
      })
      return ok({ note })
    },

    async 'state.emotion'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      const delta = Number(payload?.delta)
      if (![-1, 1].includes(delta)) return fail('invalid-delta', '情绪变化只能是 +1 或 -1')
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => {
          const today = localDayKey(now())
          const base = state.dayKey === today ? state : ensureDailyEmotion(state, now(), random).state
          const result = applyEmotionDelta(base, delta, now())
          return { ...result.state, dayKey: today }
        })
        return snapshot
      })
      return ok({})
    },

    async 'state.healBroken'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      let changed = false
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => {
          const result = clearBroken(state, now())
          changed = result.changed
          return result.state
        })
        return snapshot
      })
      return ok({ changed })
    },

    async 'state.setTiers'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      const tiers = payload?.tiers ?? {}
      for (const key of AFFECTION_TIER_KEYS) {
        const value = tiers[key]
        if (value !== undefined && String(value).length > TIER_TEXT_MAX) {
          return fail('invalid-tier', `档位文案最多 ${TIER_TEXT_MAX} 个字符`)
        }
      }
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => setTierTexts(state, tiers, now()))
        return snapshot
      })
      return ok({})
    },

    async 'state.resetTiers'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => resetTierTexts(state, now()))
        return snapshot
      })
      return ok({})
    },

    async 'memory.delete'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      const id = String(payload?.id ?? '')
      let removed = 0
      await store.mutate((snapshot) => {
        const list = snapshot.memories[bucketId] ?? []
        const next = list.filter((entry) => entry.id !== id)
        removed = list.length - next.length
        snapshot.memories[bucketId] = next
        return snapshot
      })
      return ok({ removed })
    },

    async 'memory.clear'(payload) {
      const bucketId = String(payload?.cardId ?? DEFAULT_CARD_ID)
      await store.mutate((snapshot) => {
        snapshot.memories[bucketId] = []
        return snapshot
      })
      return ok({ cleared: true })
    },

    async 'analysis.set'(payload) {
      await store.mutate((snapshot) => {
        if (payload?.enabled !== undefined) snapshot.ui.analysis.enabled = payload.enabled === true
        if (payload?.model !== undefined) {
          const model = payload.model
          snapshot.ui.analysis.model =
            model && typeof model.provider === 'string' && model.provider && typeof model.model === 'string' && model.model
              ? { provider: model.provider, model: model.model }
              : null
        }
        return snapshot
      })
      return ok({})
    },

    async 'reply.set'(payload) {
      if (payload?.silenceEnabled === undefined) return fail('invalid-payload', '缺少 silenceEnabled')
      const enabled = payload.silenceEnabled === true
      await store.mutate((snapshot) => {
        snapshot.ui.reply = { ...snapshot.ui.reply, silenceEnabled: enabled }
        return snapshot
      })
      return ok({ silenceEnabled: enabled })
    },

    async 'sticker.set'(payload) {
      let dir
      if (payload?.dir !== undefined) {
        dir = String(payload.dir ?? '').trim()
        if (dir) {
          const resolved = path.resolve(dir)
          if (!isDirectory(resolved)) return fail('invalid-dir', '表情包文件夹不存在或不是文件夹')
          dir = resolved
        }
      }
      let saved
      await store.mutate((snapshot) => {
        if (payload?.enabled !== undefined) snapshot.ui.sticker.enabled = payload.enabled === true
        if (dir !== undefined) snapshot.ui.sticker.dir = dir
        saved = { enabled: snapshot.ui.sticker.enabled, dir: snapshot.ui.sticker.dir }
        return snapshot
      })
      return ok(saved)
    },

    async 'voice.set'(payload) {
      const snapshot = store.read()
      if (payload?.toneDefault !== undefined && !isToneId(payload.toneDefault)) {
        return fail('invalid-tone', '未知的语气预设')
      }
      if (payload?.script !== undefined) {
        const wanted = String(payload.script)
        const mode = payload?.mode ?? snapshot.ui.voice.mode
        if (isVendorScriptId(wanted)) {
          if (!findVendor(snapshot.ui.voice, wanted)) return fail('invalid-script', '这家自定义厂商已被删除，请重新选择')
          if (mode === 'clone') return fail('script-mode-mismatch', '自定义厂商只支持默认音色模式')
        } else {
          const script = SCRIPTS.find((entry) => entry.id === wanted)
          if (!script) return fail('invalid-script', '未知的语音脚本')
          if (!script.modes.includes(mode === 'clone' ? 'clone' : 'default')) {
            return fail('script-mode-mismatch', `${script.label} 不支持当前模式`)
          }
        }
      }
      await store.mutate((current) => {
        const voice = current.ui.voice
        if (payload?.enabled !== undefined) voice.enabled = payload.enabled === true
        if (payload?.script !== undefined) voice.script = String(payload.script)
        if (payload?.mode !== undefined) {
          voice.mode = payload.mode === 'clone' ? 'clone' : 'default'
          // 只切模式时，原脚本可能不支持新模式（克隆专用脚本 / 只做默认音色的厂商）：
          // 自动挑一个能用的，避免设置页显示一个不在选项里的脚本。
          if (payload?.script === undefined) {
            const vendor = findVendor(voice, voice.script)
            const builtin = SCRIPTS.find((entry) => entry.id === voice.script)
            const supported = vendor ? voice.mode === 'default' : builtin?.modes.includes(voice.mode) === true
            if (!supported) voice.script = voice.mode === 'clone' ? 'mimo2.5tts-clone' : 'mimo-2.5tts'
          }
        }
        if (payload?.voiceName !== undefined) voice.voiceName = String(payload.voiceName).slice(0, 200)
        if (payload?.toneDefault !== undefined) voice.toneDefault = String(payload.toneDefault)
        if (payload?.endpointOverrides !== undefined && typeof payload.endpointOverrides === 'object') {
          const next = {}
          for (const [key, value] of Object.entries(payload.endpointOverrides)) {
            if (typeof value === 'string' && value.trim()) next[key] = value.trim()
          }
          voice.endpointOverrides = next
        }
        return current
      })
      return ok({})
    },

    /** 新建一家自定义厂商：预填一份能直接改的 JSON 模板，并切换到这个脚本。 */
    async 'voice.vendor.create'() {
      const snapshot = store.read()
      if (snapshot.ui.voice.vendors.length >= VENDORS_MAX) {
        return fail('vendors-limit', `最多 ${VENDORS_MAX} 家自定义厂商`)
      }
      const base = makeId('v', random, now).toLowerCase().replace(/[^a-z0-9_]/g, '_')
      let id = base
      let attempt = 0
      while (snapshot.ui.voice.vendors.some((vendor) => vendor.id === id)) {
        attempt += 1
        id = `${base}${attempt}`
      }
      await store.mutate((current) => {
        current.ui.voice.vendors.push({
          id,
          json: VENDOR_TEMPLATE_EXAMPLE,
          voiceName: '',
          createdAt: now(),
          updatedAt: now(),
        })
        current.ui.voice.script = vendorScriptId(id)
        current.ui.voice.mode = 'default'
        return current
      })
      return ok({ id, script: vendorScriptId(id) })
    },

    /** 改某家厂商的 JSON 模板 / 音色（保存时就校验 JSON，别等合成时才报错）。 */
    async 'voice.vendor.update'(payload) {
      const id = String(payload?.id ?? '').trim()
      const snapshot = store.read()
      if (!snapshot.ui.voice.vendors.some((vendor) => vendor.id === id)) {
        return fail('vendor-not-found', '这家自定义厂商不存在')
      }
      let json
      if (payload?.json !== undefined) {
        json = String(payload.json)
        if (json.length > VENDOR_JSON_MAX) return fail('json-too-long', `JSON 最多 ${VENDOR_JSON_MAX} 字符`)
        if (json.trim()) {
          try {
            compileVendorTemplate(json)
          } catch (error) {
            return fail('invalid-json', error instanceof Error ? error.message : String(error))
          }
        }
      }
      const voiceName = payload?.voiceName === undefined ? undefined : String(payload.voiceName).slice(0, 120)
      await store.mutate((current) => {
        const vendor = current.ui.voice.vendors.find((entry) => entry.id === id)
        if (!vendor) return current
        if (json !== undefined) vendor.json = json
        if (voiceName !== undefined) vendor.voiceName = voiceName
        vendor.updatedAt = now()
        return current
      })
      return ok({ id })
    },

    /** 删一家自定义厂商；如果正被选中就退回内置脚本。 */
    async 'voice.vendor.remove'(payload) {
      const id = String(payload?.id ?? '').trim()
      const snapshot = store.read()
      if (!snapshot.ui.voice.vendors.some((vendor) => vendor.id === id)) {
        return fail('vendor-not-found', '这家自定义厂商不存在')
      }
      await store.mutate((current) => {
        const voice = current.ui.voice
        voice.vendors = voice.vendors.filter((vendor) => vendor.id !== id)
        if (voice.script === vendorScriptId(id)) {
          voice.script = 'mimo-2.5tts'
          if (voice.mode === 'clone') voice.script = 'mimo2.5tts-clone'
        }
        return current
      })
      // 顺手清掉这家厂商的 key，避免删了还在凭据中心留一条。
      try {
        await credentials?.unset?.(vendorKeyRef(id))
      } catch {}
      return ok({ removed: true })
    },

    async 'voice.key.set'(payload) {
      const scriptId = String(payload?.scriptId ?? '')
      const ref = resolveKeyRef(scriptId)
      if (!ref) return fail('invalid-script', '未知的语音脚本')
      const value = String(payload?.value ?? '').trim()
      if (!value) return fail('invalid-key', 'API-KEY 不能为空')
      if (typeof credentials?.set !== 'function') return fail('credentials-unavailable', '凭据服务不可用')
      try {
        await credentials.set(ref, value)
      } catch (error) {
        return fail('credentials-write-failed', error instanceof Error ? error.message : String(error))
      }
      return ok({ ref, set: true })
    },

    async 'voice.key.clear'(payload) {
      const scriptId = String(payload?.scriptId ?? '')
      const ref = resolveKeyRef(scriptId)
      if (!ref) return fail('invalid-script', '未知的语音脚本')
      if (typeof credentials?.unset !== 'function') return fail('credentials-unavailable', '凭据服务不可用')
      try {
        await credentials.unset(ref)
      } catch (error) {
        return fail('credentials-write-failed', error instanceof Error ? error.message : String(error))
      }
      return ok({ ref, set: false })
    },

    async 'voice.refAudio.clear'(payload) {
      await store.mutate((snapshot) => {
        // 清掉共享槽与所有旧版按厂商存的条目，避免「清不掉」的错觉。
        snapshot.audioRefs = {}
        return snapshot
      })
      return ok({})
    },

    async 'voice.test'(payload) {
      if (!engine) return fail('engine-unavailable', '语音引擎不可用')
      const text = String(payload?.text ?? '').trim()
      if (!text) return fail('invalid-text', '请先填写要试听的文本')
      const snapshot = store.read()
      try {
        const result = await engine.synthesizeToFile({
          text,
          tone: payload?.tone,
          voice: snapshot.ui.voice,
          audioRefs: snapshot.audioRefs,
          dir,
          now,
        })
        const name = path.basename(result.file)
        return ok({ file: result.file, url: `${BRIDGE_PREFIX}/audio?name=${encodeURIComponent(name)}`, bytes: result.bytes })
      } catch (error) {
        return fail('tts-failed', error instanceof Error ? error.message : String(error))
      }
    },
  }

  const action = async (body) => {
    const type = String(body?.type ?? '')
    const handler = actions[type]
    if (!handler) return fail('unknown-action', `未知操作：${type}`)
    try {
      return await handler(body.payload ?? body ?? {})
    } catch (error) {
      log('warn', `动作 ${type} 失败：${error instanceof Error ? error.message : String(error)}`)
      return fail('action-failed', error instanceof Error ? error.message : String(error))
    }
  }

  const upload = async (body) => {
    const name = String(body?.name ?? '')
    const data = String(body?.data ?? '')
    if (!data) return fail('invalid-audio', '没有收到音频数据')
    const check = validateRefAudio({ name, data })
    if (!check.ok) return fail('invalid-audio', check.error)
    const base64 = data.startsWith('data:') ? data.slice(data.indexOf(',') + 1) : data
    await store.mutate((snapshot) => {
      // 参考音频只有「一个声音样本」，统一放共享槽；换厂商不用重新上传。
      snapshot.audioRefs = {
        shared: {
          name,
          mime: String(body?.mime ?? 'audio/wav'),
          data: base64,
          bytes: check.bytes,
          updatedAt: now(),
        },
      }
      return snapshot
    })
    return ok({ name, bytes: check.bytes })
  }

  const serveAudio = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const name = path.basename(url.searchParams.get('name') ?? '')
    if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
      writeJson(res, 400, { error: 'bad name' })
      return
    }
    const file = path.join(dir, 'audio', name)
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      writeJson(res, 404, { error: 'not found' })
      return
    }
    const ext = name.split('.').pop()?.toLowerCase()
    const mime =
      ext === 'wav' ? 'audio/wav' : ext === 'ogg' ? 'audio/ogg' : ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'
    res.writeHead(200, { 'content-type': mime, 'content-length': stat.size, 'cache-control': 'no-store' })
    fs.createReadStream(file).pipe(res)
  }

  const guard = (req, res, { method = 'POST', limit } = {}) => {
    const rejection = bridgeAuthRejection(req, connection())
    if (rejection !== undefined) {
      writeJson(res, rejection, { ok: false, error: 'host authentication required' })
      return false
    }
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { ok: false, error: 'requests must come from the local host' })
      return false
    }
    if (req.method !== method) {
      writeJson(res, 405, { ok: false, error: `method not allowed: ${req.method ?? ''}` })
      return false
    }
    void limit
    return true
  }

  const routes = [
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/state`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        writeJson(res, 200, await buildState())
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/action`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (body === undefined) {
          writeJson(res, 400, fail('invalid-body', 'malformed JSON body'))
          return
        }
        writeJson(res, 200, await action(body))
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/upload`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        const body = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES)
        if (body === undefined) {
          writeJson(res, 400, fail('invalid-body', 'malformed JSON body or too large'))
          return
        }
        writeJson(res, 200, await upload(body))
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/audio`,
      handler: (req, res) => {
        if (!guard(req, res, { method: 'GET' })) return
        serveAudio(req, res)
      },
    },
  ]

  return { routes, action, upload, buildState, actions }
}