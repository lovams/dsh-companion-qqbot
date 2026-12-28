/**
 * 预设工具集的离线守卫。
 *
 * 0.4.3 起预设为了「全工具模式」开关能即时生效，会挂载全部工程向工具插件；
 * 聊天模式由 `agent.js` 在 agent 作用域对 `FULL_ONLY_TOOLS` 加 deny。
 * 这里防止以后从 standard 预设复制时漏掉插件、漏掉 deny 名单，或把新包名
 * 无条件塞进旧宿主（应保留 !!js 包可用性保护）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { FULL_ONLY_TOOLS } from '../lib/defaults.js'

const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** 这些包必须挂载，才能被「全工具模式」在运行时放开。 */
const FULL_TOOL_PACKAGES = [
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
  '@deepseek-ai/dsh-tool-cordis',
  '@deepseek-ai/dsh-tool-document',
  '@deepseek-ai/dsh-tool-office',
  '@deepseek-ai/dsh-plugin-manager/tools',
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

test('预设挂载全部工具：聊天模式由 agent 作用域的 deny 名单遮住', () => {
  for (const name of [...FULL_TOOL_PACKAGES, ...KEPT]) {
    assert.ok(patch.includes(`'${name}'`), `预设里应挂载 ${name}`)
  }
})

test('聊天模式的 deny 名单覆盖所有工程向工具', () => {
  const expected = [
    'apply_patch',
    'job_output',
    'job_list',
    'job_kill',
    'skill',
    'create_goal',
    'get_goal',
    'update_goal',
    'exit_plan_mode',
    'subagent',
    'subagent_fork',
    'workflow',
    'ask_user_question',
    'todo_write',
    'cordis_inspect',
    'document_render',
    'document_convert',
    'document_recalculate',
    'office_render',
    'office_convert',
    'office_recalculate',
    'plugin_manager',
  ]
  for (const name of expected) assert.ok(FULL_ONLY_TOOLS.includes(name), `FULL_ONLY_TOOLS 缺少 ${name}`)
})

test('新包名带旧宿主保护：tool-cordis / tool-document / tool-office 缺包时禁用', () => {
  for (const id of ['tool-cordis', 'tool-document', 'tool-office']) {
    const row = patch.slice(patch.indexOf(`id: ${id}`), patch.indexOf('- id: ', patch.indexOf(`id: ${id}`) + 4))
    assert.match(row, /disabled: !!js/, `${id} 必须按宿主安装的包可用性决定是否启用`)
    assert.match(row, /DSH_INSTALL_DIR/, `${id} 的保护应检查宿主安装目录`)
  }
})

test('预设声明 companion 预设 id，供 agent 作用域识别自己的会话', () => {
  assert.match(patch, /presetId: companion/)
})

test('终端工具保持关闭后台任务（避免聊天模式露出残缺能力）', () => {
  const bash = patch.slice(patch.indexOf('id: tool-bash'), patch.indexOf('id: tool-pwsh'))
  const pwsh = patch.slice(patch.indexOf('id: tool-pwsh'), patch.indexOf('id: tool-fs'))
  for (const block of [bash, pwsh]) {
    assert.match(block, /enableRunInBackground: false/)
    assert.match(block, /promoteOnTimeout: false/)
  }
})

test('DSH 版本声明覆盖目标 prerelease；尚未验证版本不标 compatible', () => {
  assert.equal(manifest.version, '0.4.7')
  // `^0.3.0-rc.1` includes the 0.3.0 prerelease sequence; 0.4.0-rc.1 is exact.
  assert.equal(manifest.engines.dsh, '^0.2.2-rc.3 || ^0.3.0-rc.1 || 0.4.0-rc.1')
  assert.equal(manifest.dsh.engines.dsh, '^0.2.2-rc.3 || ^0.3.0-rc.1 || 0.4.0-rc.1')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.3.0-rc.1'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.3.0-rc.2'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.2.3-alpha.4'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.2.2-rc.3'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.4.0-rc.1'], 'unverified')
  assert.notEqual(manifest.dsh.compatibility.dshReleases['0.2.2-rc.1'], 'compatible')
})
