/**
 * 预设工具集的离线守卫：0.2.3 起「伴侣模式」只挂聊天向工具。
 * 防止以后从 standard 预设整段复制时又把工程向工具带回来，
 * 或者把最低 DSH 版本降回 rc.1。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const REMOVED = [
  '@deepseek-ai/dsh-plan-mode',
  '@deepseek-ai/dsh-tool-subagent-control',
  '@deepseek-ai/dsh-tool-subagent',
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-tool-workflow',
  '@deepseek-ai/dsh-command-goal',
  '@deepseek-ai/dsh-tool-goal',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-tool-skill',
  '@deepseek-ai/dsh-tool-ask-user',
  '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-tool-office',
  '@deepseek-ai/dsh-plugin-manager/tools',
  '@deepseek-ai/dsh-plugin-market/tools',
]

const KEPT = [
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
  '@deepseek-ai/dsh-tool-schedule',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-tool-web',
  '@deepseek-ai/dsh-tool-present',
]

test('预设不再挂载工程向工具', () => {
  for (const name of REMOVED) {
    assert.ok(!patch.includes(`'${name}'`), `预设里不应再出现 ${name}`)
  }
})

test('预设保留聊天向工具', () => {
  for (const name of KEPT) {
    assert.ok(patch.includes(`'${name}'`), `预设里应保留 ${name}`)
  }
})

test('终端工具关闭后台任务（因为没有 job_* 工具）', () => {
  const bash = patch.slice(patch.indexOf("id: tool-bash"), patch.indexOf("id: tool-pwsh"))
  const pwsh = patch.slice(patch.indexOf("id: tool-pwsh"), patch.indexOf("id: tool-fs"))
  for (const block of [bash, pwsh]) {
    assert.match(block, /enableRunInBackground: false/)
    assert.match(block, /promoteOnTimeout: false/)
  }
})

test('DSH 版本范围覆盖已验证的 0.2.x 与 0.3.x', () => {
  assert.equal(manifest.version, '0.4.2')
  // `^0.2.2-rc.3` 只覆盖到 <0.3.0-0；宿主升到 0.3 后必须显式加 `^0.3.0-rc.1`，否则被判 incompatible-version。
  assert.equal(manifest.engines.dsh, '^0.2.2-rc.3 || ^0.3.0-rc.1')
  assert.equal(manifest.dsh.engines.dsh, '^0.2.2-rc.3 || ^0.3.0-rc.1')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.3.0-rc.1'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.2.3-alpha.4'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.2.2-rc.3'], 'compatible')
  assert.notEqual(manifest.dsh.compatibility.dshReleases['0.2.2-rc.1'], 'compatible')
})
