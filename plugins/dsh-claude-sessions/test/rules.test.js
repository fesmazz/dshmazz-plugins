import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compileRule, matchPermissions, matchRule } from '../src/settings.js'

// instructions-and-settings.md section 5, rules: a rule that matches too often
// is safe, one that misses a call is not.

const CTX = { cwd: '/w/app/pkg', projectRoot: '/w/app', home: '/h/me' }
const rulesOf = (raw) => compileRule(raw, 'project').rules
const matches = (raw, call, ctx = CTX) => rulesOf(raw).some((rule) => matchRule(rule, call, ctx))
const bash = (command) => ({ name: 'bash', arguments: { command } })
const read = (...resolvedPaths) => ({ name: 'read', arguments: { file_path: 'given' }, resolvedPaths })

/** Assert the outcome of one rule for many inputs. */
function check(raw, toCall, { yes = [], no = [] }) {
  for (const input of yes) assert.equal(matches(raw, toCall(input)), true, `${raw} must match ${JSON.stringify(input)}`)
  for (const input of no) assert.equal(matches(raw, toCall(input)), false, `${raw} must not match ${JSON.stringify(input)}`)
}

test('a rule compiles to every DSH tool that does the same work', () => {
  const tools = (raw) => rulesOf(raw).map((rule) => rule.tool)
  for (const [raw, expected] of [
    ['Bash', ['bash']], ['Read(x)', ['read']], ['Edit(x)', ['edit', 'write']], ['Write', ['write']], ['Glob', ['glob']], ['Grep', ['grep']],
    ['WebFetch(domain:a.org)', ['web_fetch']], ['WebSearch', ['web_search']], ['Agent(x)', ['subagent', 'subagent_fork']], ['Task', ['subagent', 'subagent_fork']],
  ]) assert.deepEqual(tools(raw), expected, raw)
  assert.deepEqual(rulesOf(' Edit(/a (b)\n) ')[1], { tool: 'write', claudeTool: 'Edit', specifier: '/a (b)', source: 'project', raw: ' Edit(/a (b)\n) ' })
})

test('an empty or star specifier is the bare name; other forms are refused with a code', () => {
  for (const raw of ['Bash', 'Bash()', 'Bash(*)', 'Bash(:*)', 'Bash( )']) assert.equal(rulesOf(raw)[0].specifier, null, raw)
  for (const raw of ['', '(x)', '1Bash', 'Bash(x', 'Bash x', 'Bash(x) y', 'Bash(a\0b)', 'mcp__a-b__c', null, 7, ['Bash']]) {
    assert.deepEqual(compileRule(raw, 'user'), { reject: 'rule-invalid' }, String(raw))
  }
  for (const raw of ['mcp__server__tool', 'NotebookEdit(x)', 'Monitor', 'Nothing']) assert.deepEqual(compileRule(raw, 'user'), { reject: 'rule-unmapped-tool' }, raw)
})

test('a rule without specifier matches every call of its tool and no other', () => {
  assert.equal(matches('Bash', { name: 'bash', arguments: {} }), true)
  assert.equal(matches('Bash', { name: 'bash' }), true)
  assert.equal(matches('Bash', { name: 'read', arguments: {} }), false)
  assert.equal(matches('Edit', { name: 'write', arguments: {} }), true)
  assert.equal(matches('Agent', { name: 'subagent_fork', arguments: {} }), true)
})

test('a Bash prefix matches at a word boundary in every segment of a compound command', () => {
  const yes = [
    'rm', 'rm -rf x', '  rm x', 'rm\tx', 'ls && rm x', 'ls&&rm x', 'ls || rm x', 'ls; rm x', 'ls | rm', 'ls & rm x', 'ls\nrm x', 'echo `rm x`',
    'echo $(rm x)', 'echo "$(rm x)"', '(rm x)', '{ rm x; }', 'A=1 rm x', 'A=1 B=2 rm x', 'A="b c" rm x', "A='x;y' rm z", 'A="x && y" rm z',
    'sudo rm x', 'sudo -u root rm x', 'sudo -n -u root env -i A=1 rm x', 'env A=1 rm x', 'time -p rm', 'nohup rm x', 'command rm x', 'exec rm x',
    'if true; then rm x; fi', 'for f in a; do rm $f; done', '! rm x', 'rm \\\n x', '"rm" x', "r'm' x", '\\rm x', 'a() { rm x; }',
  ]
  for (const raw of ['Bash(rm:*)', 'Bash(rm *)']) check(raw, bash, { yes, no: ['rmdir x', 'echo rm', 'ls', '', 'git rm x', 'sudo ls', 'A=rm ls'] })
  check('Bash(git push:*)', bash, { yes: ['git  push origin', 'cd x && git push'], no: ['git pushy', 'git pull', 'git -C x push'] })
  // Without a space the star continues the word.
  check('Bash(npm run test*)', bash, { yes: ['npm run test', 'npm run test:unit', 'npm run tests x'], no: ['npm run build'] })
})

test('a wrapper can be named itself, and a rule may hold separators', () => {
  check('Bash(sudo:*)', bash, { yes: ['sudo rm x', 'ls; sudo ls'], no: ['rm x'] })
  check('Bash(cd a && rm:*)', bash, { yes: ['cd a && rm x'], no: ['cd a && ls'] })
})

test('a Bash specifier without star matches a segment or the whole command exactly', () => {
  check('Bash(npm run build)', bash, { yes: ['npm run build', 'ls; npm run build', ' npm  run build '], no: ['npm run build x', 'npm run'] })
  check('Bash(a | b)', bash, { yes: ['a | b'], no: ['a', 'b | a'] })
})

test('a star inside a Bash specifier stands for any text', () => {
  check('Bash(git * main)', bash, { yes: ['git push origin main', 'ls && git merge main'], no: ['git push origin dev', 'main'] })
  check('Bash(git push * --force *)', bash, { yes: ['git push origin --force', 'git push origin --force x'], no: ['git push --forced'] })
  check('Bash(*--force*)', bash, { yes: ['git push --force'], no: ['git push'] })
})

test('a command that cannot be read or followed matches', () => {
  for (const command of [undefined, null, 7, ['ls']]) assert.equal(matches('Bash(rm:*)', bash(command)), true)
  assert.equal(matches('Bash(rm:*)', { name: 'bash', arguments: null }), true)
  assert.equal(matches('Bash(rm:*)', bash(`${'env '.repeat(256)}ls`)), false)
  assert.equal(matches('Bash(rm:*)', bash(`${'env '.repeat(257)}ls`)), true)
})

test('path patterns start at the root, the home, the project or the working directory', () => {
  check('Read(//etc/hosts)', read, { yes: ['/etc/hosts'], no: ['/w/app/etc/hosts', '/etc/hosts2'] })
  check('Read(~/.ssh/**)', read, { yes: ['/h/me/.ssh/id', '/h/me/.ssh/a/b', '/h/me/.ssh'], no: ['/h/me/.sshx', '/w/app/.ssh/id'] })
  check('Read(/secrets/**)', read, { yes: ['/w/app/secrets/a'], no: ['/secrets/a', '/w/app/pkg/secrets/a'] })
  check('Read(./conf/a.json)', read, { yes: ['/w/app/pkg/conf/a.json'], no: ['/w/app/conf/a.json'] })
  check('Read(conf/a.json)', read, { yes: ['/w/app/pkg/conf/a.json'], no: ['/w/app/pkg/x/conf/a.json'] })
  check('Read(../shared/*)', read, { yes: ['/w/app/shared/a'], no: ['/w/app/pkg/shared/a'] })
  check('Read(~)', read, { yes: ['/h/me', '/h/me/x'], no: ['/h/you'] })
})

test('globs: ** any depth, * and ? within one name, and a named directory covers its content', () => {
  check('Read(/src/**/*.key)', read, { yes: ['/w/app/src/a.key', '/w/app/src/a/b/c.key'], no: ['/w/app/src/a.txt', '/w/app/a.key'] })
  check('Read(/a/**/b/**/c)', read, { yes: ['/w/app/a/b/c', '/w/app/a/x/b/b/y/c'], no: ['/w/app/a/c', '/w/app/b/c'] })
  check('Read(/src/f?.js)', read, { yes: ['/w/app/src/f1.js', '/w/app/src/f\u{1F600}.js'], no: ['/w/app/src/f.js', '/w/app/src/f12.js'] })
  check('Read(/src/*.js)', read, { yes: ['/w/app/src/a.js'], no: ['/w/app/src/a/b.js', '/w/app/src/a.jsx'] })
  check('Read(/build/)', read, { yes: ['/w/app/build', '/w/app/build/x/y'], no: ['/w/app/builds/x'] })
  check('Read(/app/[id]/f[0-9])', read, { yes: ['/w/app/app/[id]/f1', '/w/app/app/x/f[0-9]'], no: ['/w/app/app/x/y/f1'] })
  // A bare name is meant at any depth below the working directory.
  check('Read(.env)', read, { yes: ['/w/app/pkg/.env', '/w/app/pkg/a/b/.env'], no: ['/w/app/pkg/.envrc'] })
  check('Read(*.pem)', read, { yes: ['/w/app/pkg/a/k.pem'], no: ['/w/app/pkg/pem'] })
})

test('an unresolved path matches and a call without a path does not', () => {
  assert.equal(matches('Read(/a)', read(null)), true)
  assert.equal(matches('Read(/a)', read('/b', null)), true)
  assert.equal(matches('Read(/a)', read('relative')), true)
  assert.equal(matches('Read(/a)', read(`/${'x'.repeat(8192)}`)), true)
  assert.equal(matches('Read(/a)', { name: 'read', arguments: { file_path: 'x' } }), true)
  assert.equal(matches('Read(/a)', { name: 'read', arguments: {} }), false)
  assert.equal(matches('Read(~/a)', read('/b'), { cwd: '/w', projectRoot: '/w' }), true)
  assert.equal(matches('Edit(/a)', { name: 'write', arguments: { file_path: 'a' }, resolvedPaths: ['/w/app/a'] }), true)
})

test('a Read rule covers grep and glob only for a path they name', () => {
  for (const name of ['grep', 'glob']) {
    const search = (path) => ({ name, arguments: { pattern: 'x', path }, resolvedPaths: [path] })
    check('Read(/secrets/**)', search, { yes: ['/w/app/secrets'], no: ['/w/app/src'] })
    assert.equal(matches('Read(/secrets/**)', { name, arguments: { pattern: 'x' }, resolvedPaths: [] }), false)
    assert.equal(matches('Read', { name, arguments: { pattern: 'x' } }), false)
    assert.equal(matches('Read', search('/x')), true)
  }
  assert.equal(matches('Read(/secrets/**)', { name: 'edit', arguments: { file_path: 'x' }, resolvedPaths: ['/w/app/secrets/a'] }), false)
})

test('a WebFetch domain covers the host and its subdomains', () => {
  const fetch = (url) => ({ name: 'web_fetch', arguments: { url } })
  check('WebFetch(domain:Example.org)', fetch, {
    yes: ['https://example.org/x', 'http://a.b.EXAMPLE.org:8080', 'https://example.org./', `https://user${'@'}example.org/`, 'not a url', undefined],
    no: ['https://example.org.evil.net/', 'https://badexample.org/', 'https://evil.net/example.org'],
  })
  check('WebFetch(domain:*.example.org)', fetch, { yes: ['https://a.example.org'], no: ['https://other.net'] })
  // A form that is not known here cannot be excluded.
  check('WebFetch(https://example.org/*)', fetch, { yes: ['https://other.net'] })
})

test('an Agent or Skill specifier names one agent or skill', () => {
  const agent = (args) => ({ name: 'subagent_fork', arguments: args })
  check('Agent(reviewer)', agent, { yes: [{ name: 'reviewer' }, { description: ' Reviewer ' }], no: [{ name: 'other', description: 'x' }, {}] })
  check('Skill(deploy *)', (name) => ({ name: 'skill', arguments: { name } }), { yes: ['deploy'], no: ['build'] })
  assert.equal(matches('WebSearch(x)', { name: 'web_search', arguments: { queries: ['y'] } }), true)
})

test('deny comes before ask, the first rule gives the number, and nothing is ever allowed', () => {
  const permissions = { deny: [...rulesOf('Bash(rm:*)'), ...rulesOf('Edit(/a)')], ask: rulesOf('Bash') }
  const decide = (call) => {
    const found = matchPermissions(permissions, call, CTX)
    return found && [found.decision, found.number]
  }
  assert.deepEqual(decide(bash('rm x')), ['deny', 1])
  assert.deepEqual(decide({ name: 'write', arguments: { file_path: 'a' }, resolvedPaths: ['/w/app/a'] }), ['deny', 3])
  assert.deepEqual(decide(bash('ls')), ['ask', 1])
  assert.equal(decide(read('/x')), null)
})

test('matching changes neither the rule nor the call', () => {
  const call = Object.freeze({ name: 'bash', arguments: Object.freeze({ command: 'ls; rm x' }) })
  const [rule] = rulesOf('Bash(rm:*)').map(Object.freeze)
  assert.deepEqual([matchRule(rule, call, CTX), matchRule(rule, call, CTX)], [true, true])
})

test('no RegExp is built from input', () => {
  const source = readFileSync(new URL('../src/settings.js', import.meta.url), 'utf8')
  assert.ok(!/RegExp\(|\.(?:match|matchAll|search)\(/.test(source))
})

test('hostile rules and commands stay within a fixed time', () => {
  const timed = (label, run) => {
    const started = process.hrtime.bigint()
    run()
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    assert.ok(ms < 5000, `${label}: ${Math.round(ms)} ms`)
  }
  const MiB = 1024 * 1024
  const rule = (tool, specifier) => ({ tool, claudeTool: 'X', specifier, source: 'project', raw: '' })
  const commands = [
    'a;'.repeat(MiB / 2), '"'.repeat(MiB - 1), '\\"'.repeat(MiB / 2), `'"`.repeat(MiB / 2), 'env '.repeat(MiB / 4), 'sudo -a b;'.repeat(MiB / 10),
    ' '.repeat(MiB), 'A=1 '.repeat(MiB / 4), Array.from({ length: MiB / 8 }, (_, i) => `c${i}`).join(';'),
  ]
  const specifiers = ['zz:*', 'zz*', 'zz', 'a*b*c*d', '*a*a*a*b']
  const rules = Array.from({ length: 10000 }, (_, i) => rule('bash', `${specifiers[i % specifiers.length].slice(0, -2)}${i}${specifiers[i % specifiers.length].slice(-2)}`))
  for (const command of commands) timed(`command ${command.slice(0, 8)}`, () => matchPermissions({ deny: [], ask: rules }, bash(command), CTX))
  timed('10,000 globs over a short command', () => matchPermissions({ deny: rules, ask: [] }, bash('a b '.repeat(1000)), CTX))

  const deep = `/${'a/'.repeat(4000)}b`
  for (const pattern of ['**/a/'.repeat(MiB / 5), '*a'.repeat(MiB / 2), '?*'.repeat(MiB / 2), `${'**/a/'.repeat(1500)}c`, '['.repeat(MiB), '../'.repeat(MiB / 3)]) {
    timed(`pattern ${pattern.slice(0, 8)}`, () => matchRule(rule('read', pattern), read(deep, `/${'a'.repeat(8000)}`), CTX))
  }
  const paths = Array.from({ length: 10000 }, (_, i) => rule('read', `/**/a${i}*/**/*b*c`))
  timed('10,000 path rules', () => matchPermissions({ deny: paths, ask: [] }, read(`/w/app/${'a1/'.repeat(50)}x`), CTX))
})
