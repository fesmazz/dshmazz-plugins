import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGate, loadPack } from '../src/instructions.js'
import { loadSettings } from '../src/settings.js'
import { makeProject } from './helpers/project.js'

// T-30: no text of a dropped settings key reaches the plugin's data. Every
// dropped key, name and value carries its own sentinel.

const DROPPED = [
  'hooks', 'disableAllHooks', 'env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'statusLine', 'mcpServers',
  'enableAllProjectMcpServers', 'enabledMcpjsonServers', 'enabledPlugins', 'extraKnownMarketplaces', 'model', 'outputStyle', 'sandbox',
  'cleanupPeriodDays', 'forceLoginMethod', 'sentinel-key',
]

/** A settings file whose every dropped part holds `sentinel-`. */
function sentinelSettings() {
  const dropped = Object.fromEntries(DROPPED.map((key) => [key, { [`sentinel-name-${key}`]: [`sentinel-value-${key}`] }]))
  return JSON.stringify({
    ...dropped,
    permissions: { allow: ['Bash(sentinel-allow)'], defaultMode: 'sentinel-mode', additionalDirectories: ['sentinel-dir'], 'sentinel-permission': 1, deny: ['Read(/kept)'] },
  })
}

test('no name or value of a dropped key is in the settings result or the pack', async (t) => {
  const settings = sentinelSettings()
  const tree = makeProject(t, {
    files: { 'owner/.claude/settings.json': settings, 'work/app/.claude/settings.json': settings, 'work/app/.claude/settings.local.json': settings },
  })
  const gate = await createGate({ config: tree.config, projectRoot: tree.project, floor: tree.floor }, tree.seam)
  const { value } = await loadSettings(gate)
  assert.equal(value.permissions.deny.length, 3)
  assert.ok(!JSON.stringify(value).includes('sentinel'))
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
  const pack = await loadPack({ cwdLocal: tree.project, config: tree.config, home: tree.home }, tree.seam)
  assert.equal(pack.value.permissions.deny.length, 3)
  assert.ok(!JSON.stringify(pack).includes('sentinel'))
})

test('a refused rule is counted without its text', async (t) => {
  const tree = makeProject(t, { files: { 'work/app/.claude/settings.json': JSON.stringify({ permissions: { deny: ['sentinel one', `Bash(${'sentinel'.repeat(80)})`, 'Sentinel'] } }) } })
  const gate = await createGate({ config: tree.config, projectRoot: tree.project, floor: tree.floor }, tree.seam)
  const { value } = await loadSettings(gate)
  assert.deepEqual(value.warnings, [{ code: 'rule-invalid', count: 1 }, { code: 'rules-limit', count: 1 }, { code: 'rule-unmapped-tool', count: 1 }])
  assert.ok(!/sentinel/i.test(JSON.stringify(value)))
})
