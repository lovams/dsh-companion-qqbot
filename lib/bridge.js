/**
 * 设置页 HTTP 桥。
 *
 * 客户端（浏览器）与宿主同源，走 `/api/companion-mode/*`：
 *   POST /state   读取全部设置数据
 *   POST /action  统一动作入口
 *   POST /upload  上传参考音频（base64）
 *   GET  /audio   试听/回放已合成的音频文件
 *
 * 鉴权交给宿主 WebServer 路由的 `auth` 准入（本文件四条路由都显式写 `required`，
 * 要求存活 Peer）；同源/来源检查同样由宿主统一完成。本文件只做 method 与请求体校验。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  AFFECTION_INITIAL,
  AFFECTION_LABELS,
  AFFECTION_TIER_KEYS,
  AFFECTION_VALUES,
  CAPTURE_SCOPE_DEFAULT,
  CAPTURE_SCOPES,
  CARDS_MAX,
  DEFAULT_CARD_ID,
  DEFAULT_CARD_NAME,
  DEFAULT_EMOTION_WEIGHTS,
  EMOTION_LABELS,
  EMOTION_VALUES,
  LOGS_VIEW_MAX,
  MEMORY_REVIEW_EVERY,
  MEMORY_TEXT_MAX,
  PERSONA_TEMPLATES,
  PRIVACY_NOTE,
  SILENCE_SCORE_MAX,
  TIER_TEXT_MAX,
} from './defaults.js'
import {
  bucketIdFor,
  bucketKey,
  LOCAL_USER_KEY,
  normalizeUserKey,
  parseBucketKey,
} from './buckets.js'
import { cardExists, findCardById, isTemplateId, personaTemplate } from './cards.js'
import { listMemories } from './memory.js'
import { normalizeReviewState } from './memory-review.js'
import { activeBucketIdForUser } from './prompt.js'
import { silenceNudgeProbability, silenceScore } from './silence.js'
import { stickerView } from './sticker.js'
import {
  affectionLabel,
  applyAffectionDelta,
  applyEmotionDelta,
  cardProfile,
  cardTierSource,
  clearBroken,
  currentEmotionText,
  currentTierText,
  emotionLabel,
  ensureDailyEmotionFor,
  initialStateForBucket,
  normalizeEmotionWeights,
  normalizeInitialAffection,
  normalizeInvariant,
  normalizeTierTexts,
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
import {
  detectInterpreters,
  interpreterForScriptFile,
  normalizeScriptSettings,
  pickDefaultInterpreter,
  probeScriptVendor,
  removeScriptMirror,
  resolveInterpreter,
  SCRIPT_CODE_MAX,
  SCRIPT_TIMEOUT_DEFAULT_MS,
  SCRIPT_TIMEOUT_MAX_MS,
  SCRIPT_TIMEOUT_MIN_MS,
  SCRIPT_TEMPLATES,
  scriptFilePath,
  scriptTemplate,
  writeScriptMirror,
} from './script-vendor.js'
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

/**
 * 创建桥。
 * @returns {{routes: Array<{kind:'exact', path:string, auth:'required', handler:Function}>, state: Function, action: Function}}
 */
export function createBridge({
  store,
  dir,
  credentials,
  engine = undefined,
  analyzer = undefined,
  diagnoseTools = undefined,
  resolver = undefined,
  now = Date.now,
  random = Math.random,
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

  // 缺失状态时的视图兜底用固定随机源：同一个桶在两次刷新之间不能「变情绪」。
  // 真正的第一次落盘由调度器的每日情绪或第一次手动操作完成。
  const bucketState = (snapshot, bucketId) =>
    normalizeInvariant(snapshot.states?.[bucketId] ?? initialStateForBucket(snapshot, bucketId, now(), () => 0.5))

  /** 记忆复盘进度与最近结果（设置页展示 + 「立即复盘」）。 */
  const reviewView = (snapshot, bucketId) => {
    const review = normalizeReviewState(snapshot.reviews?.[bucketId])
    const total = listMemories(snapshot, bucketId).length
    return {
      sinceReview: review.sinceReview,
      threshold: MEMORY_REVIEW_EVERY,
      pending: review.sinceReview >= MEMORY_REVIEW_EVERY,
      total,
      lastReviewAt: review.lastReviewAt,
      lastReviewAtText: formatTime(review.lastReviewAt),
      lastReviewOk: review.lastReviewOk,
      lastReviewReason: review.lastReviewReason,
      lastBefore: review.lastBefore,
      lastAfter: review.lastAfter,
      lastDropped: review.lastDropped,
      lastMerged: review.lastMerged,
      lastCompressed: review.lastCompressed,
      reviewCount: review.reviewCount,
      failCount: review.failCount,
      nextAttemptAtText: review.nextAttemptAt ? formatTime(review.nextAttemptAt) : '',
    }
  }

  /** 用户键 → 展示信息（没有 resolver 时也能显示本机/原始键）。 */
  const describeUser = (userKey) => {
    const key = normalizeUserKey(userKey)
    try {
      const view = resolver?.describeUser?.(key)
      if (view) return view
    } catch {}
    return key === LOCAL_USER_KEY
      ? { userKey: key, label: '本机 / 未识别', scope: 'local', appId: '', peerId: '', nickname: '' }
      : { userKey: key, label: key, scope: 'unknown', appId: '', peerId: '', nickname: '' }
  }

  /** 已知用户：qqbot 映射 + store 里出现过的用户 + 本机（始终有）。 */
  const buildUsers = (snapshot) => {
    const lastActive = new Map()
    const counts = new Map()
    for (const record of Object.values(snapshot.sessions ?? {})) {
      const key = normalizeUserKey(record?.userKey)
      counts.set(key, (counts.get(key) ?? 0) + 1)
      const at = Number(record?.lastMessageAt) || 0
      lastActive.set(key, Math.max(lastActive.get(key) ?? 0, at))
    }
    const users = new Map()
    const push = (userKey) => {
      const key = normalizeUserKey(userKey)
      if (users.has(key)) return
      const view = describeUser(key)
      users.set(key, {
        ...view,
        userKey: key,
        sessionCount: counts.get(key) ?? 0,
        lastActiveAt: lastActive.get(key) ?? 0,
        lastActiveText: formatTime(lastActive.get(key) ?? 0),
        isLocal: key === LOCAL_USER_KEY,
      })
    }
    for (const user of resolver?.listUsers?.() ?? []) push(user.userKey)
    for (const key of lastActive.keys()) push(key)
    // 关闭隔离 / 换 appId / 会话被淘汰后，旧用户桶仍然留在磁盘上。把它们也列出来，
    // 设置页才能继续查看或清理这些「暗数据」，而不是只能重新打开隔离才看得到。
    for (const mapName of ['states', 'memories', 'logs', 'reviews']) {
      for (const key of Object.keys(snapshot?.[mapName] ?? {})) {
        const owner = parseBucketKey(key).userKey
        if (owner !== LOCAL_USER_KEY) push(owner)
      }
    }
    push(LOCAL_USER_KEY)
    return [...users.values()].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? 1 : -1
      if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt - a.lastActiveAt
      return String(a.label).localeCompare(String(b.label))
    })
  }

  /** 设置页默认选中：请求值 > store 记忆 > 最近活跃的 QQ 用户 > 本机。 */
  const pickUserKey = (snapshot, requested) => {
    const raw = String(requested ?? '').trim()
    const users = buildUsers(snapshot)
    if (raw && users.some((user) => user.userKey === raw)) return raw
    // 隔离被显式关闭时，默认回到本机桶（旧用户桶仍可在下拉框里手动切换查看）。
    if (resolver && resolver.enabled === false) return LOCAL_USER_KEY
    const remembered = String(snapshot?.ui?.lastUserKey ?? '').trim()
    if (remembered && users.some((user) => user.userKey === remembered)) return remembered
    const mapped = users.find((user) => !user.isLocal)
    return mapped?.userKey ?? LOCAL_USER_KEY
  }

  const buildBuckets = (snapshot, userKey) => {
    const user = normalizeUserKey(userKey)
    const buckets = []
    const push = (cardId, name, isDefault) => {
      const id = bucketKey(user, cardId)
      const state = bucketState(snapshot, id)
      // 档位文案挂在卡片上（默认桶挂在 ui.defaultTiers），同一用户的每个数据桶
      // 看到的是同一份 —— 它是人设的一部分，不随用户变化。
      const tierSource = cardTierSource(snapshot, cardId)
      const tiers = tierTexts(tierSource)
      const profile = cardProfile(snapshot, cardId)
      const memories = listMemories(snapshot, id)
      const logs = (snapshot.logs?.[id] ?? []).slice(-LOGS_VIEW_MAX).reverse()
      buckets.push({
        id,
        cardId,
        userKey: user,
        name,
        isDefault,
        isTemplate: isTemplateId(cardId),
        isActive: isDefault ? snapshot.ui.activeCardId === null : snapshot.ui.activeCardId === cardId,
        state: {
          affection: state.affection,
          affectionLabel: affectionLabel(state.affection),
          tierText: currentTierText(state, tierSource),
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
        profile: {
          initialAffection: profile.initialAffection,
          initialAffectionLabel: affectionLabel(profile.initialAffection),
          emotionWeights: profile.emotionWeights,
        },
        memories: memories.map((entry) => ({
          id: entry.id,
          content: entry.content,
          createdAt: entry.createdAt,
          createdAtText: formatTime(entry.createdAt),
          mergedFrom: entry.mergedFrom ?? 0,
        })),
        review: reviewView(snapshot, id),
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
    const templateHasData = (cardId) => {
      const id = bucketKey(user, cardId)
      return Boolean(
        snapshot.states?.[id] ||
          (snapshot.memories?.[id]?.length ?? 0) > 0 ||
          (snapshot.logs?.[id]?.length ?? 0) > 0 ||
          snapshot.reviews?.[id],
      )
    }
    for (const card of snapshot.cards) push(card.id, card.name, false)
    // 内置模板不占自定义卡名额，也不在「未启用」时制造空桶；启用中的模板
    // 或留下过状态/记忆/日志的模板才进入状态页的下拉框。
    for (const template of PERSONA_TEMPLATES) {
      if (snapshot.ui.activeCardId !== template.id && !templateHasData(template.id)) continue
      push(template.id, template.name, false)
    }
    push(DEFAULT_CARD_ID, DEFAULT_CARD_NAME, true)
    return buckets
  }

  const buildState = async (requestedUserKey = undefined) => {
    const snapshot = store.read()
    const keys = await readKeyStatus()
    const users = buildUsers(snapshot)
    const selectedUserKey = pickUserKey(snapshot, requestedUserKey)
    const selectedUser = users.find((user) => user.userKey === selectedUserKey) ?? {
      ...describeUser(selectedUserKey),
      isLocal: selectedUserKey === LOCAL_USER_KEY,
      sessionCount: 0,
      lastActiveAt: 0,
      lastActiveText: '',
    }
    const voice = snapshot.ui.voice
    // 沉默开关的「当前倾向」：跟着正在生效的数据桶走。
    const silenceBucketId = activeBucketIdForUser(snapshot, selectedUserKey)
    const silenceState = bucketState(snapshot, silenceBucketId)
    const silenceDigits = silenceScore(silenceState)
    const silenceProbability = silenceNudgeProbability(silenceState)
    const silenceCardId = parseBucketKey(silenceBucketId).cardId
    const silenceBucketName = findCardById(snapshot, silenceCardId)?.name ?? DEFAULT_CARD_NAME
    // 参考音频是「一个声音样本」，不分厂商：共享槽 + 旧版按厂商的条目都认。
    const pool = snapshot.audioRefs ?? {}
    const sharedRef =
      pool.shared ?? Object.values(pool).find((entry) => entry?.data)
    const refAudio = sharedRef
      ? { name: sharedRef.name, bytes: sharedRef.bytes, updatedAtText: formatTime(sharedRef.updatedAt) }
      : undefined
    // 自定义厂商每家一个脚本（`vendor:<id>`），与内置脚本同形，设置页直接复用下拉框。
    const vendors = voice.vendors.map((vendor, index) => {
      const resolvedInterpreter = resolveInterpreter(vendor.script?.interpreter)
      return {
        id: vendor.id,
        scriptId: vendorScriptId(vendor.id),
        kind: vendor.kind,
        name: vendor.name,
        label: vendorLabel(vendor, index),
        json: vendor.json,
        voiceName: vendor.voiceName,
        script: vendor.script,
        interpreter: vendor.script?.interpreter ?? '',
        interpreterFound: Boolean(resolvedInterpreter),
        resolvedInterpreter: resolvedInterpreter ?? '',
        scriptPath: scriptFilePath(dir, vendor.id, vendor.script?.interpreter),
        updatedAtText: formatTime(vendor.updatedAt),
        hasKey: keys[vendorScriptId(vendor.id)] === true,
      }
    })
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
        scriptKind: vendor.kind,
        vendorId: vendor.id,
        label: vendor.label,
        hint:
          vendor.kind === 'script'
            ? '脚本适配器：插件把请求写进 stdin，脚本把音频写进 output；签名、轮询、SDK 都交给脚本。'
            : '自定义厂商：音色与 API-KEY 都可以留空，其余照官方文档粘进 JSON。',
        modes: ['default'],
        needsRefAudio: false,
        supportsInstruction: true,
        supportsTone: true,
        refFormats: REF_AUDIO_FORMATS,
        defaultEndpoint: '',
        defaultModel: '',
        voiceExample: vendor.kind === 'script' ? '传给脚本的 voice 字段（可留空）' : '留空 = 用 JSON 里写死的音色',
        endpoint: '',
        hasKey: vendor.hasKey,
        keyRef: keyChain(vendor.scriptId)[0],
        keyFallbacks: keyChain(vendor.scriptId).slice(1),
        scriptPath: vendor.scriptPath,
        interpreter: vendor.interpreter,
        interpreterFound: vendor.interpreterFound,
      })),
    ]
    return ok({
      dataDir: dir,
      users,
      selectedUserKey,
      selectedUser,
      // 多用户隔离事实（设置页如实展示；解析不到 qqbot 映射时会标注「未启用」）。
      isolation: {
        // resolver 缺失只代表当前进程没挂身份解析（例如单测里直接建桥），
        // 不代表用户关掉了隔离；关掉是显式配置 `userIsolation: false`。
        enabled: resolver ? resolver.enabled !== false : true,
        available: resolver?.available === true,
        qqbotDataDir: resolver?.dataDir ?? '',
        note:
          resolver && resolver.enabled !== false
            ? '私聊按 QQ 用户隔离，群聊按群隔离；群内所有成员共享该群的状态与记忆。'
            : resolver
              ? '配置里关闭了多用户隔离（userIsolation: false）：所有会话共用本机桶。'
              : '未接入 QQ 身份解析：当前只有本机一个数据桶。',
      },
      cards: snapshot.cards.map((card) => ({
        id: card.id,
        name: card.name,
        body: card.body,
        createdAtText: formatTime(card.createdAt),
        bodyExcerpt: excerpt(card.body, 60),
      })),
      templates: PERSONA_TEMPLATES.map((template) => ({
        id: template.id,
        name: template.name,
        tagline: template.tagline,
        description: template.description,
        body: template.body,
        bodyExcerpt: excerpt(template.body, 96),
        isActive: snapshot.ui.activeCardId === template.id,
      })),
      cardsMax: CARDS_MAX,
      activeCardId: snapshot.ui.activeCardId,
      buckets: buildBuckets(snapshot, selectedUserKey),
      reviewThreshold: MEMORY_REVIEW_EVERY,
      analysis: {
        enabled: snapshot.ui.analysis.enabled !== false,
        model: snapshot.ui.analysis.model,
        scope: snapshot.ui.analysis.scope,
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
      tools: {
        full: snapshot.ui.tools.full === true,
        // 宿主提供了自检回调时，设置页才显示「挂载自检」按钮。
        diagnostics: typeof diagnoseTools === 'function',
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
        scriptCodeMax: SCRIPT_CODE_MAX,
        scriptTimeout: {
          defaultMs: SCRIPT_TIMEOUT_DEFAULT_MS,
          minMs: SCRIPT_TIMEOUT_MIN_MS,
          maxMs: SCRIPT_TIMEOUT_MAX_MS,
        },
        // 新建脚本厂商时按「python3 → python → node」选默认解释器；Node 是 DSH
        // 自带的，所以没装 Python 也能直接跑脚本适配器。
        interpreters: detectInterpreters(),
        scriptTemplates: SCRIPT_TEMPLATES,
        scripts: scriptViews,
        scriptsForMode: {
          default: [...scriptsForMode('default').map((script) => script.id), ...vendors.map((vendor) => vendor.scriptId)],
          clone: scriptsForMode('clone').map((script) => script.id),
        },
        refAudio,
        refAudioFormats: REF_AUDIO_FORMATS,
      },
      affectionValues: AFFECTION_VALUES,
      affectionLabels: AFFECTION_LABELS,
      emotionValues: EMOTION_VALUES,
      emotionLabels: EMOTION_LABELS,
      initialAffection: AFFECTION_INITIAL,
      defaultEmotionWeights: DEFAULT_EMOTION_WEIGHTS,
      memoryTextMax: MEMORY_TEXT_MAX,
      tierTextMax: TIER_TEXT_MAX,
    })
  }

  const findUserCard = (snapshot, id) => snapshot.cards.find((card) => card.id === id)

  /** 内置模板只保存用户改过的档位；缺项继续用模板自带文案。 */
  const templateTierOverrides = (tiers, defaults) => {
    const out = {}
    for (const key of AFFECTION_TIER_KEYS) {
      const raw = tiers?.[key]
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (!value) continue
      if (defaults && String(defaults[key] ?? '').trim() === value) continue
      out[key] = value
    }
    return Object.keys(out).length > 0 ? out : null
  }

  /** 目录存在性判断（桥接里同步做，错误由调用方转成可读提示）。 */
  const isDirectory = (target) => {
    try {
      return fs.statSync(target).isDirectory()
    } catch {
      return false
    }
  }

  const touchBucket = (snapshot, bucketId, mutate) => {
    const state = normalizeInvariant(
      snapshot.states?.[bucketId] ?? initialStateForBucket(snapshot, bucketId, now(), random),
    )
    const next = mutate(state) ?? state
    snapshot.states[bucketId] = normalizeInvariant({ ...next, updatedAt: now() })
    return snapshot
  }

  /**
   * 动作的目标数据桶：优先显式 `bucketId`（`user::card`），
   * 其次 `userKey + cardId`，两者都没有时回落到「本机 + 默认卡」。
   * 老的 `{ cardId }` 调用因此保持原样（本机桶）。
   */
  const actionBucket = (snapshot, payload) => {
    const explicit = String(payload?.bucketId ?? '').trim()
    if (explicit) {
      const parsed = parseBucketKey(explicit)
      // 显式给的桶必须真的存在：前端拿着已删除卡片的 bucketId 点「清空」时，
      // 静默回落到默认桶会清错对象，比报错危险得多。
      if (parsed.cardId !== DEFAULT_CARD_ID && !cardExists(snapshot, parsed.cardId)) return null
      return bucketIdFor(snapshot, parsed.userKey, parsed.cardId)
    }
    const cardId = String(payload?.cardId ?? '').trim()
    if (cardId && cardId !== DEFAULT_CARD_ID && !cardExists(snapshot, cardId)) return null
    return bucketIdFor(snapshot, payload?.userKey, payload?.cardId)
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
        while (snapshot.cards.some((entry) => entry.id === id) || isTemplateId(id)) {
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
        // 状态/记忆按「用户 × 卡片」懒创建：不为每个已知用户预先铺一遍空桶。
        return snapshot
      })
      return ok({ created: true })
    },

    async 'card.update'(payload) {
      const id = String(payload?.id ?? '')
      if (!findUserCard(store.read(), id)) return fail('card-not-found', '人设卡不存在')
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

    /**
     * 设置某张卡的初始好感与每日情绪分布。
     *
     * 只影响之后新建的状态桶（新用户 / 新卡首次聊天）和每日情绪重掷；
     * 已经存在的状态不会被改写（要立即改当前值仍用状态页的手动 ±1）。
     */
    async 'card.setProfile'(payload) {
      const rawCardId = String(payload?.cardId ?? '').trim()
      const cardId =
        rawCardId || (payload?.bucketId ? parseBucketKey(payload.bucketId).cardId : DEFAULT_CARD_ID)
      if (cardId !== DEFAULT_CARD_ID && !cardExists(store.read(), cardId)) {
        return fail('card-not-found', '人设卡不存在')
      }
      const initialAffection = normalizeInitialAffection(payload?.initialAffection)
      if (initialAffection === null) {
        return fail('invalid-affection', '初始好感度必须是 -1 到 5 的整数')
      }
      const emotionWeights = normalizeEmotionWeights(payload?.emotionWeights)
      if (!emotionWeights) {
        return fail('invalid-emotion-weights', '情绪分布需要 4 个 0 到 100 的数字，且至少一个大于 0')
      }
      await store.mutate((snapshot) => {
        if (cardId === DEFAULT_CARD_ID) {
          snapshot.ui.defaultInitialAffection = initialAffection
          snapshot.ui.defaultEmotionWeights = emotionWeights
        } else if (isTemplateId(cardId)) {
          snapshot.ui.templateProfiles = { ...(snapshot.ui.templateProfiles ?? {}) }
          snapshot.ui.templateProfiles[cardId] = { initialAffection, emotionWeights }
        } else {
          const card = snapshot.cards.find((entry) => entry.id === cardId)
          if (!card) return snapshot
          card.initialAffection = initialAffection
          card.emotionWeights = emotionWeights
          card.updatedAt = now()
        }
        return snapshot
      })
      return ok({})
    },

    async 'card.resetProfile'(payload) {
      const rawCardId = String(payload?.cardId ?? '').trim()
      const cardId =
        rawCardId || (payload?.bucketId ? parseBucketKey(payload.bucketId).cardId : DEFAULT_CARD_ID)
      if (cardId !== DEFAULT_CARD_ID && !cardExists(store.read(), cardId)) {
        return fail('card-not-found', '人设卡不存在')
      }
      await store.mutate((snapshot) => {
        if (cardId === DEFAULT_CARD_ID) {
          snapshot.ui.defaultInitialAffection = null
          snapshot.ui.defaultEmotionWeights = null
        } else if (isTemplateId(cardId)) {
          snapshot.ui.templateProfiles = { ...(snapshot.ui.templateProfiles ?? {}) }
          delete snapshot.ui.templateProfiles[cardId]
        } else {
          const card = snapshot.cards.find((entry) => entry.id === cardId)
          if (!card) return snapshot
          card.initialAffection = null
          card.emotionWeights = null
          card.updatedAt = now()
        }
        return snapshot
      })
      return ok({})
    },

    async 'card.delete'(payload) {
      const id = String(payload?.id ?? '')
      if (!findUserCard(store.read(), id)) return fail('card-not-found', '人设卡不存在')
      await store.mutate((snapshot) => {
        snapshot.cards = snapshot.cards.filter((card) => card.id !== id)
        // 删除所有用户下这张卡的桶（本机是裸卡片键，QQ 用户是 `user::card`）。
        for (const mapName of ['states', 'memories', 'logs', 'reviews']) {
          for (const key of Object.keys(snapshot[mapName] ?? {})) {
            if (parseBucketKey(key).cardId === id) delete snapshot[mapName][key]
          }
        }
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
      if (id !== null && (id === DEFAULT_CARD_ID || !cardExists(store.read(), id))) {
        return fail('card-not-found', '人设卡不存在')
      }
      await store.mutate((snapshot) => {
        snapshot.ui.activeCardId = id
        const bucketId = id ?? DEFAULT_CARD_ID
        snapshot.states[bucketId] = ensureDailyEmotionFor(
          snapshot,
          bucketId,
          snapshot.states[bucketId] ?? initialStateForBucket(snapshot, bucketId, now(), random),
          now(),
          random,
        ).state
        return snapshot
      })
      return ok({ activeCardId: id })
    },

    async 'state.affection'(payload) {
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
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
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
      const delta = Number(payload?.delta)
      if (![-1, 1].includes(delta)) return fail('invalid-delta', '情绪变化只能是 +1 或 -1')
      await store.mutate((snapshot) => {
        touchBucket(snapshot, bucketId, (state) => {
          const today = localDayKey(now())
          const base =
            state.dayKey === today ? state : ensureDailyEmotionFor(snapshot, bucketId, state, now(), random).state
          const result = applyEmotionDelta(base, delta, now())
          return { ...result.state, dayKey: today }
        })
        return snapshot
      })
      return ok({})
    },

    async 'state.healBroken'(payload) {
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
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
      // 档位文案属于人设：只按 cardId 写卡片（默认桶写 ui.defaultTiers），
      // 不再落到某个用户的状态桶里。
      const cardId = String(payload?.cardId ?? parseBucketKey(payload?.bucketId).cardId ?? DEFAULT_CARD_ID)
      if (cardId !== DEFAULT_CARD_ID && !cardExists(store.read(), cardId)) {
        return fail('card-not-found', '人设卡不存在')
      }
      const tiers = payload?.tiers ?? {}
      for (const key of AFFECTION_TIER_KEYS) {
        const value = tiers[key]
        if (value !== undefined && String(value).length > TIER_TEXT_MAX) {
          return fail('invalid-tier', `档位文案最多 ${TIER_TEXT_MAX} 个字符`)
        }
      }
      await store.mutate((snapshot) => {
        if (cardId === DEFAULT_CARD_ID) {
          snapshot.ui.defaultTiers = normalizeTierTexts(tiers)
        } else if (isTemplateId(cardId)) {
          // 模板的档位文案按「覆盖模板默认值」保存，清空某一档可以回到模板自己的写法。
          const overrides = templateTierOverrides(tiers, personaTemplate(cardId)?.tiers)
          snapshot.ui.templateTiers = { ...(snapshot.ui.templateTiers ?? {}) }
          if (overrides) snapshot.ui.templateTiers[cardId] = overrides
          else delete snapshot.ui.templateTiers[cardId]
        } else {
          const card = snapshot.cards.find((entry) => entry.id === cardId)
          if (!card) return snapshot
          card.tiers = normalizeTierTexts(tiers)
          card.updatedAt = now()
        }
        return snapshot
      })
      return ok({})
    },

    async 'state.resetTiers'(payload) {
      const cardId = String(payload?.cardId ?? parseBucketKey(payload?.bucketId).cardId ?? DEFAULT_CARD_ID)
      if (cardId !== DEFAULT_CARD_ID && !cardExists(store.read(), cardId)) {
        return fail('card-not-found', '人设卡不存在')
      }
      await store.mutate((snapshot) => {
        if (cardId === DEFAULT_CARD_ID) {
          snapshot.ui.defaultTiers = null
        } else if (isTemplateId(cardId)) {
          snapshot.ui.templateTiers = { ...(snapshot.ui.templateTiers ?? {}) }
          delete snapshot.ui.templateTiers[cardId]
        } else {
          const card = snapshot.cards.find((entry) => entry.id === cardId)
          if (!card) return snapshot
          card.tiers = null
          card.updatedAt = now()
        }
        return snapshot
      })
      return ok({})
    },

    async 'memory.delete'(payload) {
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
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
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
      await store.mutate((snapshot) => {
        snapshot.memories[bucketId] = []
        // 记忆清空后复盘进度也归零，避免「刚清空又立刻触发复盘」。
        snapshot.reviews[bucketId] = normalizeReviewState({
          ...snapshot.reviews?.[bucketId],
          sinceReview: 0,
          nextAttemptAt: 0,
        })
        return snapshot
      })
      return ok({ cleared: true })
    },

    /**
     * 立即复盘（手动）。自动复盘由调度器在「每新增 50 条」时触发；
     * 这里给用户一个不等阈值的入口，同时用于排查模型返回格式。
     */
    async 'memory.review'(payload) {
      const bucketId = actionBucket(store.read(), payload)
      if (!bucketId) return fail('bucket-not-found', '数据桶不存在：人设卡可能已被删除，请刷新设置页')
      if (!analyzer?.reviewBucket) return fail('review-unavailable', '记忆复盘不可用（分析器未挂载）')
      const result = await analyzer.reviewBucket(bucketId, { manual: true })
      if (result?.status === 'applied') return ok(result)
      if (result?.status === 'empty') return ok(result)
      return fail(
        `review-${result?.status ?? 'failed'}`,
        result?.reason ?? result?.error ?? '复盘没有完成，请查看日志',
      )
    },

    /** 记住设置页选中的用户（只是界面偏好，不参与提示词）。 */
    async 'user.select'(payload) {
      const userKey = String(payload?.userKey ?? '').trim().slice(0, 300)
      await store.mutate((snapshot) => {
        snapshot.ui.lastUserKey = userKey
        return snapshot
      })
      return ok({ userKey })
    },

    async 'analysis.set'(payload) {
      await store.mutate((snapshot) => {
        if (payload?.enabled !== undefined) snapshot.ui.analysis.enabled = payload.enabled === true
        if (payload?.scope !== undefined) {
          snapshot.ui.analysis.scope = CAPTURE_SCOPES.includes(payload.scope) ? payload.scope : CAPTURE_SCOPE_DEFAULT
        }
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

    /**
     * 全工具模式开关。只改一个持久化字段；预设内的插件在下一个同步周期
     * （或下一次 pre-step）按它给每个 agent 加/撤工具限制，不需要重启。
     */
    async 'tools.set'(payload) {
      if (typeof payload?.full !== 'boolean') return fail('invalid-payload', '缺少 full')
      const full = payload.full === true
      await store.mutate((snapshot) => {
        snapshot.ui.tools = { ...(snapshot.ui.tools ?? {}), full }
        return snapshot
      })
      return ok({ full })
    },

    /**
     * 全工具挂载自检：只读活的伴侣 agent 实际可见的工具名，不改变任何状态。
     * 结果里的 `full` 取自调用时的设置，设置页用它判断「应该隐藏」还是「应该放开」。
     */
    async 'tools.diagnose'() {
      if (typeof diagnoseTools !== 'function') {
        return fail('diagnostics-unavailable', '当前宿主没有提供工具挂载自检接口')
      }
      let result
      try {
        result = await diagnoseTools()
      } catch (error) {
        return fail('diagnostics-failed', `工具挂载自检失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        return fail('diagnostics-failed', '工具挂载自检返回了无效结果')
      }
      return ok({ ...result, full: store.read().ui.tools.full === true })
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

    /**
     * 新建一家自定义厂商并切换过去。
     *
     * `kind` 缺省仍是 `json`（兼容旧调用）；设置页会显式传 `script`。
     * 脚本厂商默认按「python3 → python → node」选解释器，没装 Python 时
     * 自动落到 Node —— DSH 本身就跑在 Node 上，脚本功能不需要额外安装。
     */
    async 'voice.vendor.create'(payload) {
      const snapshot = store.read()
      if (snapshot.ui.voice.vendors.length >= VENDORS_MAX) {
        return fail('vendors-limit', `最多 ${VENDORS_MAX} 家自定义厂商`)
      }
      if (payload?.kind !== undefined && payload.kind !== 'script' && payload.kind !== 'json') {
        return fail('invalid-kind', '自定义厂商类型只能是 script 或 json')
      }
      const kind = payload?.kind === 'script' ? 'script' : 'json'
      const base = makeId('v', random, now).toLowerCase().replace(/[^a-z0-9_]/g, '_')
      let id = base
      let attempt = 0
      while (snapshot.ui.voice.vendors.some((vendor) => vendor.id === id)) {
        attempt += 1
        id = `${base}${attempt}`
      }
      const interpreters = detectInterpreters()
      const preferred = pickDefaultInterpreter(interpreters)
      const interpreter = preferred?.path ?? 'python3'
      const script = {
        interpreter,
        timeoutMs: SCRIPT_TIMEOUT_DEFAULT_MS,
        code: scriptTemplate(interpreter),
      }
      await store.mutate((current) => {
        current.ui.voice.vendors.push({
          id,
          kind,
          name: '',
          json: VENDOR_TEMPLATE_EXAMPLE,
          voiceName: '',
          script,
          createdAt: now(),
          updatedAt: now(),
        })
        current.ui.voice.script = vendorScriptId(id)
        current.ui.voice.mode = 'default'
        return current
      })
      return ok({ id, script: vendorScriptId(id), kind, interpreter, scriptPath: scriptFilePath(dir, id, interpreter) })
    },

    /**
     * 改自定义厂商：类型、名称、音色、JSON 模板、脚本配置。
     *
     * JSON 在保存时就编译校验；脚本只做长度/超时校验，允许先存半成品
     * （草稿），真正合成前由 `voiceReadiness()` 再拦一次空代码/空解释器。
     */
    async 'voice.vendor.update'(payload) {
      const id = String(payload?.id ?? '').trim()
      const snapshot = store.read()
      const currentVendor = snapshot.ui.voice.vendors.find((vendor) => vendor.id === id)
      if (!currentVendor) {
        return fail('vendor-not-found', '这家自定义厂商不存在')
      }
      if (payload?.kind !== undefined && payload.kind !== 'script' && payload.kind !== 'json') {
        return fail('invalid-kind', '自定义厂商类型只能是 script 或 json')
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
      let name
      if (payload?.name !== undefined) {
        name = String(payload.name ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 40)
      }
      const voiceName = payload?.voiceName === undefined ? undefined : String(payload.voiceName).slice(0, 120)
      let script
      if (payload?.script !== undefined) {
        const raw = payload.script
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return fail('invalid-script', '脚本配置必须是一个对象')
        }
        if (raw.code !== undefined && String(raw.code ?? '').length > SCRIPT_CODE_MAX) {
          return fail('script-too-long', `脚本最多 ${SCRIPT_CODE_MAX} 字符`)
        }
        if (raw.interpreter !== undefined) {
          if (typeof raw.interpreter !== 'string' || /[\r\n\0]/.test(raw.interpreter)) {
            return fail('invalid-interpreter', '解释器必须是单行文本（命令名或可执行文件路径）')
          }
          if (raw.interpreter.trim().length > 260) {
            return fail('invalid-interpreter', '解释器路径最多 260 字符')
          }
        }
        if (raw.timeoutMs !== undefined) {
          const timeout = Number(raw.timeoutMs)
          if (!Number.isFinite(timeout) || timeout < SCRIPT_TIMEOUT_MIN_MS || timeout > SCRIPT_TIMEOUT_MAX_MS) {
            return fail('invalid-timeout', `超时要在 ${SCRIPT_TIMEOUT_MIN_MS / 1000}～${SCRIPT_TIMEOUT_MAX_MS / 1000} 秒之间`)
          }
        }
        script = normalizeScriptSettings(raw, currentVendor.script)
      }
      let saved
      await store.mutate((current) => {
        const vendor = current.ui.voice.vendors.find((entry) => entry.id === id)
        if (!vendor) return current
        if (payload?.kind !== undefined) vendor.kind = payload.kind
        if (name !== undefined) vendor.name = name
        if (json !== undefined) vendor.json = json
        if (voiceName !== undefined) vendor.voiceName = voiceName
        if (script !== undefined) vendor.script = script
        vendor.updatedAt = now()
        saved = { ...vendor, script: { ...vendor.script } }
        return current
      })
      let scriptPath = scriptFilePath(dir, id, saved?.script?.interpreter)
      let mirrorError = ''
      try {
        if (saved?.kind === 'script') {
          scriptPath = writeScriptMirror({ dir, vendor: { ...saved, id } })
        } else {
          removeScriptMirror({ dir, vendorId: id })
        }
      } catch (error) {
        mirrorError = error instanceof Error ? error.message : String(error)
        log('warn', `脚本镜像写入失败（不影响从配置里的代码运行）：${mirrorError}`)
      }
      return ok({ id, scriptPath, mirrorError })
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
      try {
        removeScriptMirror({ dir, vendorId: id })
      } catch {}
      return ok({ removed: true })
    },

    /** 检测脚本厂商的环境：解释器是否存在、镜像文件是否已写入。不运行用户脚本。 */
    async 'voice.vendor.probe'(payload) {
      const id = String(payload?.id ?? '').trim()
      const vendor = store.read().ui.voice.vendors.find((entry) => entry.id === id)
      if (!vendor) return fail('vendor-not-found', '这家自定义厂商不存在')
      const interpreter =
        payload?.interpreter === undefined ? vendor.script?.interpreter : String(payload.interpreter ?? '').trim()
      if (!interpreter) return fail('invalid-interpreter', '请先填解释器（python3 / node / 绝对路径）')
      return ok(probeScriptVendor({ dir, vendor, interpreter }))
    },

    /** 从本机文件导入脚本内容（只读一次；保存仍由 voice.vendor.update 负责）。 */
    async 'voice.vendor.import'(payload) {
      const id = String(payload?.id ?? '').trim()
      const vendor = store.read().ui.voice.vendors.find((entry) => entry.id === id)
      if (!vendor) return fail('vendor-not-found', '这家自定义厂商不存在')
      const rawPath = String(payload?.path ?? '').trim()
      if (!rawPath) return fail('invalid-path', '请填脚本文件的绝对路径')
      const file = path.resolve(rawPath)
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        return fail('file-not-found', `找不到文件：${file}`)
      }
      if (!stat.isFile()) return fail('not-a-file', `不是普通文件：${file}`)
      if (stat.size > SCRIPT_CODE_MAX) {
        return fail('script-too-large', `脚本最多 ${SCRIPT_CODE_MAX} 字符（当前文件 ${stat.size} 字节）`)
      }
      let code
      try {
        code = fs.readFileSync(file, 'utf8')
      } catch (error) {
        return fail('read-failed', `读取失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (!code.trim()) return fail('empty-file', '这个文件是空的')
      if (code.includes('\u0000')) return fail('binary-file', '这个文件看起来是二进制，不是脚本源码')
      const interpreter =
        interpreterForScriptFile(file, detectInterpreters()) || String(vendor.script?.interpreter ?? '').trim()
      return ok({ path: file, code, interpreter, bytes: stat.size })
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
      // 清掉共享槽与所有旧版按厂商存的条目，避免「清不掉」的错觉。
      // 只重写独立的参考音频文件，不触碰会话/状态等其他数据。
      store.writeAudioRefs({})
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
    // 参考音频只有「一个声音样本」，统一放共享槽；换厂商不用重新上传。
    store.writeAudioRefs({
      shared: {
        name,
        mime: String(body?.mime ?? 'audio/wav'),
        data: base64,
        bytes: check.bytes,
        updatedAt: now(),
      },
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
      auth: 'required',
      handler: async (req, res) => {
        if (!guard(req, res)) return
        // 客户端每次刷新把当前选中的用户带上来；没有 body 时回落到最近活跃用户。
        // 测试/宿主可能传入没有请求体的假 req，这里只在可迭代时读取。
        const body =
          typeof req?.[Symbol.asyncIterator] === 'function' ? ((await readJsonBody(req)) ?? {}) : {}
        writeJson(res, 200, await buildState(body?.userKey))
      },
    },
    {
      kind: 'exact',
      path: `${BRIDGE_PREFIX}/action`,
      auth: 'required',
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
      auth: 'required',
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
      auth: 'required',
      handler: (req, res) => {
        if (!guard(req, res, { method: 'GET' })) return
        serveAudio(req, res)
      },
    },
  ]

  return { routes, action, upload, buildState, actions }
}
