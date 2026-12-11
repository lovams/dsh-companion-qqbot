/**
 * qqbot 身份解析：只读它的 `model-prefs.json` 与 `members-*.json`。
 *
 * 覆盖：c2c / group 映射、会话反查、昵称、缓存刷新、缺文件与关闭开关。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createUserResolver,
  isQqUserKey,
  isolationEnabled,
  parseQqSessionKey,
  resolveQqbotDataDir,
  userKeyFromSessionKey,
} from '../lib/identity.js'

const APP = '1905946485'
const USER_A = '582605D2E15E279BE9829FCFEB285B17'
const USER_B = '788AE1B610AA22E2F0A46A97CDF8757C'
const GROUP = 'ABCDEF0123456789'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'companion-identity-'))
}

function writePrefs(dir, sessionIds, extra = {}) {
  fs.writeFileSync(path.join(dir, 'model-prefs.json'), JSON.stringify({ sessionIds, ...extra }), 'utf8')
}

function writeMembers(dir, profiles) {
  const hash = crypto.createHash('sha256').update(APP).digest('hex')
  fs.writeFileSync(path.join(dir, `members-${hash}.json`), JSON.stringify({ version: 1, appId: APP, owners: [], profiles }), 'utf8')
}

test('sessionKey 解析：c2c / group / 非法值', () => {
  assert.deepEqual(parseQqSessionKey(`qqbot:${APP}:c2c:${USER_A}`), {
    appId: APP,
    scope: 'c2c',
    peerId: USER_A,
    key: `qqbot:${APP}:c2c:${USER_A}`,
  })
  assert.equal(parseQqSessionKey(`qqbot:${APP}:group:${GROUP}`)?.scope, 'group')
  assert.equal(parseQqSessionKey('qqbot:1:private:x'), undefined)
  assert.equal(parseQqSessionKey('wechat:1:c2c:x'), undefined)
  assert.equal(parseQqSessionKey(''), undefined)
  assert.equal(userKeyFromSessionKey(`qqbot:${APP}:c2c:${USER_A}`), `qqbot:${APP}:c2c:${USER_A}`)
  assert.equal(isQqUserKey(`qqbot:${APP}:group:${GROUP}`), true)
  assert.equal(isQqUserKey('local'), false)
})

test('数据目录：显式配置 > QQBOT_DATA_DIR > ~/.dsh-qqbot', () => {
  assert.equal(
    resolveQqbotDataDir({ config: { qqbotDataDir: '/tmp/qq' }, env: {}, home: '/home/u' }),
    path.resolve('/tmp/qq'),
  )
  assert.equal(
    resolveQqbotDataDir({ config: {}, env: { QQBOT_DATA_DIR: '/tmp/env-qq' }, home: '/home/u' }),
    path.resolve('/tmp/env-qq'),
  )
  assert.equal(resolveQqbotDataDir({ config: {}, env: {}, home: '/home/u' }), path.join('/home/u', '.dsh-qqbot'))
  assert.equal(
    resolveQqbotDataDir({ config: { userIsolation: { dataDir: '~/qqbot' } }, env: {}, home: '/home/u' }),
    path.join('/home/u', 'qqbot'),
  )
})

test('隔离开关：默认开启，显式 false 关闭', () => {
  assert.equal(isolationEnabled({}), true)
  assert.equal(isolationEnabled({ userIsolation: false }), false)
  assert.equal(isolationEnabled({ userIsolation: { enabled: false } }), false)
  assert.equal(isolationEnabled({ userIsolation: { enabled: true } }), true)
})

test('会话 → 用户：两个私聊 + 一个群，昵称从 members 读', () => {
  const dir = tmpDir()
  writePrefs(dir, {
    [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a',
    [`qqbot:${APP}:c2c:${USER_B}`]: 'session-b',
    [`qqbot:${APP}:group:${GROUP}`]: 'session-g',
    'qqbot:other:c2c:NOISE': 'session-x',
  })
  writeMembers(dir, {
    [USER_A]: { nickname: '小明', scene: 'c2c', sceneName: '', claimedAt: 1 },
    [USER_B]: { nickname: '小美', scene: 'c2c', sceneName: '', claimedAt: 1 },
  })
  const resolver = createUserResolver({ dataDir: dir })

  assert.equal(resolver.enabled, true)
  assert.equal(resolver.available, true)
  assert.equal(resolver.resolveSessionUser('session-a'), `qqbot:${APP}:c2c:${USER_A}`)
  assert.equal(resolver.resolveSessionUser('session-g'), `qqbot:${APP}:group:${GROUP}`)
  assert.equal(resolver.resolveSessionUser('session-x'), 'qqbot:other:c2c:NOISE')
  assert.equal(resolver.resolveSessionUser('missing'), undefined)

  const users = resolver.listUsers()
  assert.equal(users.length, 4)
  const a = users.find((user) => user.userKey === `qqbot:${APP}:c2c:${USER_A}`)
  assert.equal(a.label, 'QQ 用户 · 小明')
  assert.equal(a.nickname, '小明')
  assert.deepEqual(a.sessionIds, ['session-a'])
  const group = users.find((user) => user.userKey === `qqbot:${APP}:group:${GROUP}`)
  assert.equal(group.scope, 'group')
  assert.ok(group.label.startsWith('QQ 群 · '))

  assert.equal(resolver.describeUser('local').label, '本机 / 未识别')
  assert.equal(resolver.describeUser('weird-key').label, 'weird-key')
})

test('缓存：prefs 变化后重新读取；文件消失后回落到不可用', () => {
  const dir = tmpDir()
  writePrefs(dir, { [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a' })
  const resolver = createUserResolver({ dataDir: dir })
  assert.equal(resolver.resolveSessionUser('session-a'), `qqbot:${APP}:c2c:${USER_A}`)
  assert.equal(resolver.resolveSessionUser('session-new'), undefined)

  // 改文件（字节数不同，确保 stat 变化能被看到）。
  writePrefs(dir, {
    [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a',
    [`qqbot:${APP}:c2c:${USER_B}`]: 'session-new',
  })
  assert.equal(resolver.resolveSessionUser('session-new'), `qqbot:${APP}:c2c:${USER_B}`)

  fs.rmSync(path.join(dir, 'model-prefs.json'))
  assert.equal(resolver.available, false)
  assert.equal(resolver.resolveSessionUser('session-a'), undefined)
})

test('关闭隔离 / 没有 prefs：解析结果为空但不抛错', () => {
  const dir = tmpDir()
  const empty = createUserResolver({ dataDir: dir })
  assert.equal(empty.available, false)
  assert.deepEqual(empty.listUsers(), [])
  assert.equal(empty.resolveSessionUser('anything'), undefined)

  writePrefs(dir, { [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a' })
  const off = createUserResolver({ dataDir: dir, config: { userIsolation: false } })
  assert.equal(off.enabled, false)
  assert.equal(off.available, false)
  assert.equal(off.resolveSessionUser('session-a'), undefined)
  assert.deepEqual(off.listUsers(), [])
})
test('读取失败只粘 2 秒：权限恢复后能自愈（同一 stamp）', { skip: process.platform === 'win32' }, () => {
  const dir = tmpDir()
  const file = path.join(dir, 'model-prefs.json')
  fs.writeFileSync(file, JSON.stringify({ sessionIds: { [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a' } }), 'utf8')

  let clock = 1_000_000
  const resolver = createUserResolver({ dataDir: dir, now: () => clock })
  assert.equal(resolver.available, true)

  // chmod 不改变 mtime/size/inode：stamp 不变，模拟同一文件短暂不可读。
  fs.chmodSync(file, 0o000)
  const broken = createUserResolver({ dataDir: dir, now: () => clock })
  assert.equal(broken.available, false, '第一次读失败')
  fs.chmodSync(file, 0o600)

  clock += 1_000
  assert.equal(broken.available, false, '2 秒内继续用失败缓存')
  clock += 5_000
  assert.equal(broken.available, true, '超过 2 秒后重新读取')
  assert.equal(broken.resolveSessionUser('session-a'), `qqbot:${APP}:c2c:${USER_A}`)
})
