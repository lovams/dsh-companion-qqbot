/**
 * 宿主契约的纯静态守卫：发布元数据别漏、版本声明别写偏。
 *
 * 这些字段一旦不一致，安装/激活阶段的行为会分叉（两处 engines 分别被读取），
 * 或者 tarball 里少文件导致设置页/预设整块失效。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('宿主版本声明：顶层 engines 与 dsh.engines 必须一致', () => {
  assert.equal(typeof manifest.engines?.dsh, 'string')
  assert.equal(manifest.engines.dsh, manifest.dsh?.engines?.dsh)
  // Include the 0.3.0 prerelease series and 0.4.0-rc.x; 0.2.x is no longer supported.
  assert.match(manifest.engines.dsh, /^\^0\.3\.0-rc\.1 \|\| \^0\.4\.0-rc\.1$/)
})

test('兼容性表包含当前验证版本且标为 compatible', () => {
  const releases = manifest.dsh?.compatibility?.dshReleases
  assert.equal(typeof releases, 'object')
  assert.equal(releases['0.3.0-rc.1'], 'compatible')
  assert.equal(releases['0.4.0-rc.2'], 'unverified')
  assert.equal(releases['0.2.3-alpha.4'], undefined)
  assert.equal(releases['0.2.2-rc.3'], undefined)
  assert.match(manifest.dsh.compatibility.note, /0\.3\.0-rc\.1/)
  assert.doesNotMatch(manifest.dsh.compatibility.note, /支持 0\.2\.2-rc\.3 起的 0\.2\.x/)
})

test('发布清单包含宿主入口、客户端入口与运行库', () => {
  for (const file of ['index.js', 'agent.js', 'client.js', 'lib/', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(file), `files 必须包含 ${file}`)
  }
  assert.equal(manifest.exports['./agent'], './agent.js')
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.dsh?.client?.platform, 'web')
})

test('包版本不低于 0.4.2（0.4.1 + DSH 0.3.0-rc.1 兼容）', () => {
  const [major, minor, patch] = manifest.version.split('.').map(Number)
  assert.equal(major, 0)
  assert.ok(minor > 4 || (minor === 4 && patch >= 2), `发布版本必须不低于 0.4.2，当前 ${manifest.version}`)
  assert.ok(Number.isInteger(patch))
})
