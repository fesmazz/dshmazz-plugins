import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildCatalog, normalizeConfig, resolveRoute } from '../src/policy.js'

const GUIDE = readFileSync(new URL('../../../docs/delegation-models.md', import.meta.url), 'utf8')

test('the profile of the visual check in the guide routes to its model', () => {
  const example = GUIDE.split('### Example: a visual check')[1].split('\n## ')[0]
  const [, name, provider, model] = /profiles:\n {6}([\w-]+):\n {8}provider: (\S+)\n {8}model: (\S+)\n/.exec(example)
  const catalog = buildCatalog(normalizeConfig({ profiles: { [name]: { provider, model } } }))
  assert.deepEqual(resolveRoute(catalog, { profile: name }), { provider, model, profile: name })
  assert.ok(example.includes(`with the profile \`${name}\``), 'the request names the profile')
  // What the example says about a catalog that has only this profile.
  assert.equal(catalog.defaultProfile, name)
})
