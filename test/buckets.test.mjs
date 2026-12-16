import test from 'node:test'
import assert from 'node:assert/strict'

import {
  bucketIdFor,
  bucketKey,
  cardIdOfBucket,
  isLocalBucketKey,
  legacyBucketKeys,
  LOCAL_USER_KEY,
  normalizeCardId,
  normalizeUserKey,
  parseBucketKey,
  resolveCardId,
  userKeyOfBucket,
} from '../lib/buckets.js'
import { normalizeStore } from '../lib/store.js'

const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'

test('本机桶继续用裸卡片 id（旧数据与桌面端行为不变）', () => {
  assert.equal(bucketKey(undefined, 'default'), 'default')
  assert.equal(bucketKey(LOCAL_USER_KEY, 'card_abc'), 'card_abc')
  assert.equal(bucketKey('  ', ''), 'default')
  assert.equal(isLocalBucketKey('card_abc'), true)
  assert.equal(isLocalBucketKey(`${QQ}::card_abc`), false)
})

test('QQ 用户桶：userKey::cardId 往返无损', () => {
  const key = bucketKey(QQ, 'card_mxidftpk_urvz')
  assert.equal(key, `${QQ}::card_mxidftpk_urvz`)
  assert.deepEqual(parseBucketKey(key), { userKey: QQ, cardId: 'card_mxidftpk_urvz' })
  assert.equal(userKeyOfBucket(key), QQ)
  assert.equal(cardIdOfBucket(key), 'card_mxidftpk_urvz')

  // 群聊用户键同样含单冒号，不能被拆错。
  const group = 'qqbot:1905946485:group:ABCDEF'
  assert.deepEqual(parseBucketKey(bucketKey(group, 'default')), { userKey: group, cardId: 'default' })
})

test('桶键边界：空值、末尾分隔符、非法卡片', () => {
  assert.deepEqual(parseBucketKey(''), { userKey: LOCAL_USER_KEY, cardId: 'default' })
  assert.deepEqual(parseBucketKey('::'), { userKey: LOCAL_USER_KEY, cardId: '::' }, '开头就是分隔符时按本机处理')
  assert.deepEqual(parseBucketKey(`${QQ}::`), { userKey: QQ, cardId: 'default' })
  assert.equal(normalizeUserKey(null), LOCAL_USER_KEY)
  assert.equal(normalizeCardId(''), 'default')
})

test('卡片已删除时回落到默认卡，但仍保留用户维度', () => {
  const snapshot = normalizeStore({ cards: [{ id: 'card_a', name: 'A', body: '' }] })
  assert.equal(resolveCardId(snapshot, 'card_a'), 'card_a')
  assert.equal(resolveCardId(snapshot, 'card_missing'), 'default')
  assert.equal(bucketIdFor(snapshot, QQ, 'card_a'), `${QQ}::card_a`)
  assert.equal(bucketIdFor(snapshot, QQ, 'card_missing'), `${QQ}::default`)
  assert.equal(bucketIdFor(snapshot, undefined, 'card_a'), 'card_a')
})

test('legacyBucketKeys：本机键 + 所有卡片，不含 QQ 桶', () => {
  const snapshot = normalizeStore({
    cards: [{ id: 'card_a', name: 'A', body: '' }],
    states: { default: {}, card_a: {}, [`${QQ}::card_a`]: {} },
  })
  const keys = legacyBucketKeys(snapshot)
  assert.ok(keys.includes('default'))
  assert.ok(keys.includes('card_a'))
  assert.equal(keys.some((key) => key.includes('::')), false)
})

test('内置模板也是合法数据桶：本机与 QQ 用户都保留模板 id', () => {
  const snapshot = normalizeStore({ cards: [{ id: 'card_a', name: 'A', body: '' }] })
  assert.equal(resolveCardId(snapshot, 'tpl_cold'), 'tpl_cold')
  assert.equal(bucketIdFor(snapshot, QQ, 'tpl_cold'), `${QQ}::tpl_cold`)
  assert.equal(bucketIdFor(snapshot, undefined, 'tpl_cold'), 'tpl_cold')
})
