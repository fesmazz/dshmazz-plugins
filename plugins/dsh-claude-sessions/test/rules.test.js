import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { absolutePath, compileRule, matchPermissions, matchRule, pathArguments } from '../src/settings.js'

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
  // Past the limit the command is not followed, and the word decides.
  assert.equal(matches('Bash(rm:*)', bash(`${'env '.repeat(257)}rm x`)), true)
  assert.equal(matches('Bash(rm:*)', bash(`${'env '.repeat(257)}ls`)), false)
  assert.equal(matches('Bash(rm:*)', bash(`sudo -u me tar c ${'file '.repeat(400)}`)), false)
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

test('a long host ends in a match in a short time, and a long path is still compared', () => {
  const rules = (count) => ({ deny: Array.from({ length: count }, (_, i) => rulesOf(`WebFetch(domain:d${i}.org)`)[0]), ask: [] })
  const decide = (url, count) => matchPermissions(rules(count), { name: 'web_fetch', arguments: { url } }, CTX)
  const distinct = (length) => Array.from({ length }, (_, i) => String.fromCodePoint(0x4E00 + (i % 20000))).join('')
  const marks = (length) => `a${'\u0301\u0316'.repeat(length / 2)}`
  const started = performance.now()
  for (const [host, count] of [[marks(1 << 20), 1], [marks(1 << 18), 1], [distinct(1 << 20), 1], [distinct(1 << 14), 20], [distinct(1 << 12), 500], [distinct(1000), 500]]) {
    for (const url of [`http://${host}/x`, `\thttp:\\\\${host}`, `http:${host}`]) {
      if (host.length > 1024) assert.equal(decide(url, count)?.decision, 'deny')
      else decide(url, count)
    }
  }
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`)
  for (const tail of ['a', '\u4e2d']) {
    assert.equal(decide(`https://other.net/${tail.repeat(20_000)}`, 500), null)
    assert.equal(decide(`https://x.d7.org/?q=${tail.repeat(20_000)}`, 500)?.number, 8)
  }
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

test('redirections, assignments, line joins and comments do not hide the command word', () => {
  const yes = [
    'rm>/dev/null -rf x', '2>/dev/null rm x', '>/dev/null rm x', '2>&1 rm x', '&>/dev/null rm x', '>&- rm x', '<in rm x', '<<<"a b" rm x', '{fd}>x rm y', '> "a b" rm x',
    'r\\\nm x', 'rm \\\n x', 'A=b\\ c rm x', 'A="x y" "rm" x', 'env "A=b c" rm x', 'A="$(echo "a b")" rm x', 'A=$(date) rm x', "A=$'it\\'s a' rm x", 'A="x\ny" rm z',
    '# don\'t\nA="x y" rm z', 'ls # it\'s\nA="x y" rm z', 'cat <<EOF\ndon\'t\nEOF\nA="x\ny" rm z', 'cat <<-\'E F\'\n\tdon\'t\n\tE F\nA="x\ny" rm z',
    'x=$((1<<2))\nA="x\ny" rm z', 'diff <(rm x) y', 'case a in a) rm x;; esac',
  ]
  check('Bash(rm:*)', bash, { yes, no: ['rmdir>/dev/null x', '2>rm ls', 'ls >rm', 'ls 2>&1', 'echo "a b" rm', "A='rm x' ls", 'ls <<< rm'] })
  check('Bash(git push:*)', bash, { yes: ['git push>/tmp/x', 'git 2>/dev/null push'], no: ['git pushy>/tmp/x'] })
})

test('a wrapper, a shell option and eval lead to the command they run', () => {
  const yes = [
    'timeout 5 rm x', 'timeout -s KILL 5 rm x', 'timeout "$T" rm x', 'nice rm x', 'nice -n 5 rm x', 'stdbuf -oL rm x', 'setsid rm x', 'builtin rm x', 'ls | xargs rm', 'xargs -n 1 rm',
    'bash -c "rm x"', "sh -c 'ls; rm x'", 'bash -lc "A=\'b c\' rm x"', 'bash -o pipefail -c "ls\nrm x"', 'sudo -u me bash -c "rm x"', 'xargs sh -c \'A="b c" rm\'',
    'eval "rm x"', 'eval rm x', "eval 'A=\"b c\"' rm x", 'bash -c "bash -c \\"A=\'b c\' rm x\\""',
  ]
  check('Bash(rm:*)', bash, { yes, no: ['timeout 5 ls', 'nice rmdir x', 'bash -c "rmdir x"', 'eval "echo rmdir"', 'bash rm.sh', 'xargs ls'] })
  assert.equal(matches('Bash(rm:*)', bash(`${'eval '.repeat(100)}rm x`)), true)
  assert.equal(matches('Bash(rm:*)', bash(`${'eval '.repeat(100)}ls`)), false)
})

test('a space before the star of a prefix rule changes nothing', () => {
  check('Bash(git push :*)', bash, { yes: ['git push', 'git push origin'], no: ['git pushy', 'git pull'] })
})

test('a rule covers the other DSH tools that do the same work', () => {
  const send = { name: 'terminal_send', arguments: { sessionId: 't', text: 'r' } }
  assert.deepEqual([matches('Bash', send), matches('Bash(rm:*)', send), matches('Read', send)], [true, true, false])
  const image = (path) => ({ name: 'read_image', arguments: { file_path: 'x' }, resolvedPaths: [path] })
  check('Read(/secrets/**)', image, { yes: ['/w/app/secrets/a.png'], no: ['/w/app/a.png'] })
  const flow = { name: 'workflow', arguments: { script: '', meta: { name: 'x', description: 'y' } } }
  assert.deepEqual([matches('Agent', flow), matches('Task(reviewer)', flow), matches('Bash', flow)], [true, true, false])
  for (const tool of ['Edit', 'Write']) {
    const editor = (path) => ({ name: 'str_replace_editor', arguments: { command: 'create', path }, resolvedPaths: [path] })
    check(`${tool}(/a/**)`, editor, { yes: ['/w/app/a/b'], no: ['/w/app/b'] })
    assert.equal(matches(`${tool}(/a/**)`, { name: 'str_replace_editor', arguments: {} }), true)
  }
})

test('a bare rule covers a script, and a rule with a specifier does not', () => {
  const script = { name: 'run_code', arguments: { code: 'rm x' } }
  for (const tool of ['Bash', 'Read', 'Edit', 'Write', 'Task', 'Agent']) {
    for (const raw of [tool, `${tool}()`, `${tool}(*)`]) assert.equal(matches(raw, script), true, raw)
    assert.equal(matches(`${tool}(x)`, script), false, tool)
  }
  for (const raw of ['Glob', 'Grep', 'WebFetch', 'WebSearch']) assert.equal(matches(raw, script), false, raw)
})

test('a patch is matched by every path it names, and always when it cannot be read', () => {
  const patch = (...lines) => ({ name: 'apply_patch', arguments: { input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') } })
  for (const raw of ['Edit(./secrets/**)', 'Write(./secrets/**)']) {
    for (const lines of [
      ['*** Add File: secrets/a', '+x'], ['*** Update File: b', '@@', '-x', '+y', '*** Delete File: ./secrets/a'], ['*** Update File: b', '*** Move to: x/../secrets/a'],
      ['*** Add File: /w/app/pkg/secrets/a'], ['*** Add File: ~/x'], ['***Add File: b'], ['*** Add File:'], ['*** Add File: '], ['*** Rename File: b'], ['+*** Add File: b'],
    ]) assert.equal(matches(raw, patch(...lines)), true, `${raw} ${lines}`)
    assert.equal(matches(raw, patch('*** Add File: b', '+*** Add File: secrets/a', '*** End of File')), false)
    assert.equal(matches(raw, { ...patch('*** Add File: b'), resolvedPaths: ['/w/app/pkg/b', '/w/app/pkg/secrets/a'] }), true)
    assert.equal(matches(raw, { name: 'apply_patch', arguments: {} }), true)
  }
  assert.equal(matches('Read(./secrets/**)', patch('*** Add File: secrets/a')), false)
  assert.deepEqual(pathArguments(patch('*** Add File: a b', '+x', '*** Update File: c', '*** Move to: d')), ['a b', 'c', 'd'])
  assert.deepEqual([pathArguments(patch()), pathArguments(read('/x')), pathArguments({ name: 'read', arguments: { path: 7 } })], [null, ['given'], null])
})

test('a patch with long or many paths is decided in a short time', () => {
  const rules = { deny: Array.from({ length: 500 }, (_, i) => rulesOf(`Edit(/q${i}/x)`)[0]), ask: [] }
  const decide = (...paths) => matchPermissions(rules, { name: 'apply_patch', arguments: { input: paths.map((path) => `*** Add File: ${path}`).join('\n') } }, CTX)
  const winding = (length) => `${'b'.repeat(length / 2)}/${'a/../'.repeat(length / 10)}../x`
  const started = process.cpuUsage()
  // A path no system can have is not resolved, and neither are too many paths.
  assert.equal(decide(winding(64 * 1024))?.number, 1)
  assert.equal(decide(...Array(257).fill('x'))?.number, 1)
  assert.equal(decide(...Array(33).fill(winding(8150)))?.number, 1)
  assert.equal(decide(...Array(31).fill(winding(8150))), null)
  const { user, system } = process.cpuUsage(started)
  assert.ok(user + system < 1e6, `${Math.round((user + system) / 1000)} ms`)
  assert.equal(decide(...Array(256).fill('x')), null)
  assert.equal(decide(winding(2000)), null)
  assert.equal(decide('a/../../q7/x')?.number, 8)
  assert.equal(decide(`${winding(2000)}/../../q7/x`)?.number, 8)
})

test('the headers of a patch are read as the patch tool reads them', () => {
  const paths = (...lines) => pathArguments({ name: 'apply_patch', arguments: { input: ['*** Begin Patch', '*** Add File: ok', ...lines, '*** End Patch'].join('\n') } })
  for (const [line, path] of [
    ['\u0085*** Add File: secret/k', 'secret/k'], [' *** Add File: secret/a\u2028b', 'secret/a\u2028b'], ['\u3000*** Delete File: k\u0085\r', 'k'],
    ['*** Add File: x\r/../secret/k', 'x\r/../secret/k'], ['*** Add File:  /../secret/k', ' /../secret/k'], ['*** Add File: \uFEFF/../secret/k', '\uFEFF/../secret/k'],
    ['*** Move to: k\uFEFF', 'k\uFEFF'],
  ]) assert.deepEqual(paths(line), ['ok', path], JSON.stringify(line))
  // Only a line feed ends a line.
  assert.deepEqual(paths('+x\r*** Add File: secret/k'), ['ok'])
})

test('a changed patch or directory is read again', () => {
  const call = { name: 'apply_patch', arguments: { input: '*** Add File: b' } }
  assert.equal(matches('Edit(//w/app/a)', call), false)
  assert.equal(matches('Edit(//w/app/b)', call, { ...CTX, cwd: '/w/app' }), true)
  assert.equal(matches('Edit(//w/app/b)', call), false)
  call.arguments.input = '*** Add File: ../a'
  assert.equal(matches('Edit(//w/app/a)', call), true)
})

test('an absolute path without dot segments is that of the system', () => {
  for (const path of ['a', './a//b/', '../../../a', '/a/../../b/.', '..', '', 'a/b/../c', '/', 'a...b/..c']) {
    assert.equal(absolutePath(path, '/w/app/'), posix.resolve('/w/app', path), path)
  }
  assert.deepEqual([absolutePath('a', undefined), absolutePath('~/a', '/w'), absolutePath('a\0', '/w'), absolutePath('a'.repeat(8193), '/w')], [null, null, null, null])
})

test('arguments that are no text match, and a changed call is read again', () => {
  const odd = { toString: 1, valueOf: 1 }
  assert.equal(matches('WebFetch(domain:a.org)', { name: 'web_fetch', arguments: { url: odd } }), true)
  assert.equal(matches('Edit(/a)', { name: 'apply_patch', arguments: { input: odd } }), true)
  const call = { name: 'web_fetch', arguments: { url: 'https://b.org' } }
  assert.equal(matches('WebFetch(domain:a.org)', call), false)
  call.arguments.url = 'https://a.org'
  assert.equal(matches('WebFetch(domain:a.org)', call), true)
})

test('a rule on a link matches by the lexical path and a rule on its target by the real path', () => {
  const linked = read('/w/app/current/key', '/data/v1/key')
  for (const [raw, expected] of [['Read(/current/**)', true], ['Read(//data/**)', true], ['Read(/other/**)', false]]) assert.equal(matches(raw, linked), expected, raw)
})

test('composed and decomposed names are the same name', () => {
  const [composed, decomposed] = ['caf\u00e9', 'cafe\u0301']
  for (const [rule, given] of [[composed, decomposed], [decomposed, composed]]) {
    assert.equal(matches(`Read(/${rule}/**)`, read(`/w/app/${given}/a`)), true)
    assert.equal(matches(`Bash(${rule}:*)`, bash(`${given} x`)), true)
    assert.equal(matches(`Agent(${rule})`, { name: 'subagent', arguments: { name: given } }), true)
  }
})

test('a skill rule is read in the spelling under which the skill is exposed', () => {
  const skill = (name) => ({ name: 'skill', arguments: { name } })
  for (const raw of ['Skill(my_deploy)', 'Skill(My deploy)', 'Skill(my-deploy:*)']) check(raw, skill, { yes: ['my-deploy', 'my_deploy'], no: ['mydeploy', 'my-deploy-2'] })
})

test('one work budget covers a decision; when it is spent the rule matches', () => {
  const path = `/w/app/pkg/${'a/'.repeat(1895)}c`
  const hostile = Array.from({ length: 500 }, () => rulesOf(`Edit(**/${'?/'.repeat(240)}b)`)).flat()
  const call = { name: 'edit', arguments: { file_path: 'x' }, resolvedPaths: [path] }
  const started = process.hrtime.bigint()
  const found = matchPermissions({ deny: hostile, ask: [] }, call, CTX)
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(found?.decision, 'deny')
  // About 30 ms on the build machine; the unbounded search took 27 s.
  assert.ok(ms < 1000, `${Math.round(ms)} ms`)

  // Full lists of ordinary rules stay inside the budget.
  const lists = {
    deny: Array.from({ length: 1000 }, (_, i) => rulesOf(`Edit(**/dir${i}/**/*.k*y)`)).flat(), ask: Array.from({ length: 1000 }, (_, i) => rulesOf(`Edit(name${i}.txt)`)).flat(),
  }
  assert.equal(matchPermissions(lists, { ...call, resolvedPaths: Array(2).fill(`/w/app/pkg/${'some/dir/'.repeat(10)}file.txt`) }, CTX), null)
  const commands = { deny: Array.from({ length: 1000 }, (_, i) => rulesOf(`Bash(tool${i} * --force *)`)[0]), ask: Array.from({ length: 1000 }, (_, i) => rulesOf(`Bash(tool${i}:*)`)[0]) }
  assert.equal(matchPermissions(commands, bash(`cat > notes.md <<'EOF'\n${'some words of a longer note.\n'.repeat(400)}EOF\nls`), CTX), null)
})

test('the length of the directories counts in the work of every path rule', () => {
  const long = `/${'d'.repeat(4000)}`
  const rules = { deny: Array.from({ length: 1000 }, (_, i) => rulesOf(`Edit(//q${i}/x)`)[0]), ask: [] }
  const decide = (ctx) => matchPermissions(rules, { name: 'edit', arguments: { file_path: '/a' }, resolvedPaths: ['/a'] }, { ...CTX, cwd: '/w', projectRoot: '/w', ...ctx })
  assert.equal(decide({}), null)
  for (const ctx of [{ cwd: long }, { projectRoot: long }]) assert.equal(decide(ctx)?.decision, 'deny', Object.keys(ctx)[0])
})

test('text that is not a simple command matches when it holds the command word', () => {
  const tail = '\nA="x\ny" rm z\n2'
  const yes = [
    'eval -- "rm x"', 'eval -- rm x', 'coproc rm x', 'trap "rm x" EXIT', 'su -c "rm x"', '/bin/bash -lc "rm x"', 'for f do rm x; done', '$SUDO rm x', 'exec$X rm x',
    `((1<<2))${tail}`, `x=$((1<<2))${tail}`, `x=$[1<<2]${tail}`, `a[1<<2]=1${tail}`, 'a[1 + 2]=3 rm x', 'a=(1 2) rm x',
    'echo `echo \\`A="b c" rm x\\``', 'echo "${x:-$(rm y)}"', 'echo "unbalanced\nrm x', "bash -c $'ls\\nrm x'", "bash -c $'ls\\x0arm\\x20x'", 'bash -c "r\\$\'m\' x"', '$(echo a\\\\\nrm x)', '$(r\\\nm x)',
    // Accepted: the word stands only in the text.
    'cat <<EOF\nuse rm with care\nEOF', 'eval "echo rm"', 'git commit -m "$(date) rm"',
  ]
  const no = ['git status', 'npm test', 'echo "$(date)"', 'cat <<EOF\nrmdir, farm and rm_x\nEOF', 'for f in a; do rmdir $f; done', 'echo "${x}"', 'a=(1 2)']
  check('Bash(rm:*)', bash, { yes, no })
  check('Bash(*--force*)', bash, { yes: ['echo $(date)'], no: ['echo a'] })
  check('Bash(npm run test*)', bash, { yes: ['$(npm run test:unit)', '$(npm run tests)'], no: ['$(npm run build)', '$(npm run retest)'] })
})

test('the words of a longer rule must stand in order and close together', () => {
  const words = (n) => 'x '.repeat(n)
  check('Bash(git push:*)', bash, {
    yes: ['$(git push)', '$("git"  pu\\\nsh o)', `$(git ${words(127)}push)`, `$(git >${'x'.repeat(999)} push)`],
    no: ['$(git status)', '$(push git)', '$(git pushy)', `$(git status; echo ${words(128)}push)`, `git commit -F - <<EOF\n${words(128)}push\nEOF`],
  })
})

test('words and signs are split as the shell splits them', () => {
  const yes = [
    'A=\u00a0b rm x', 'A=x\u037e#y rm z', 'A=\u0338b rm x', "A=$$'\\' rm x'", '# a\\\nrm x', 'echo a\\\\\nrm x', '>&-rm x', 'env a-b=1 rm x', 'echo a#b; rm x',
  ]
  check('Bash(rm:*)', bash, { yes, no: ['echo a \\\nrm x', '# x'] })
  check('Bash(echo 2)', bash, { yes: ['echo "2">x'], no: ['echo 2>x'] })
})

test('a rule that starts with a star matches a command that is too long to search', () => {
  assert.equal(matches('Bash(*--force*)', bash(`echo ${'a'.repeat(16 * 1024)}`)), true)
  assert.equal(matches('Bash(git * main)', bash(`echo ${'a'.repeat(16 * 1024)}`)), false)
})

test('a megabyte of syntax that is not followed is read in one pass', () => {
  const MiB = 1024 * 1024
  const fastest = (command) => Math.min(...[1, 2, 3].map(() => {
    const started = process.hrtime.bigint()
    assert.equal(matches('Bash(zz:*)', bash(command)), false)
    return Number(process.hrtime.bigint() - started) / 1e6
  }))
  for (const share of [0.1, 0.5, 0.9]) {
    const command = `${'<<A '.repeat((MiB * share) / 4)}\n${'\n'.repeat(MiB * (1 - share))}`
    const ms = fastest(command)
    assert.ok(ms < 200, `here-documents ${share}: ${Math.round(ms)} ms`)
  }
  for (const unit of ['\\', '$\\', '`', '(', 'eval ', 'a[', '\\n', 'git ']) {
    const ms = fastest(`$(${unit.repeat(MiB / unit.length)}`)
    assert.ok(ms < 1000, `${unit}: ${Math.round(ms)} ms`)
  }
})

/** Alternating marks above and below: the engine sorts them in quadratic time. */
const marks = (length) => '\u0301\u0316'.repeat(length / 2)
const millisecondsOf = (run) => {
  const started = process.hrtime.bigint()
  run()
  return Number(process.hrtime.bigint() - started) / 1e6
}

test('a long run of combining marks matches at once', () => {
  const MiB = 1024 * 1024
  for (const command of [`echo a${marks(MiB)}`, `$(echo a${marks(MiB)})`, `echo a${'\u0301""\u0316\\'.repeat(MiB / 5)}`]) {
    const ms = millisecondsOf(() => assert.equal(matches('Bash(zz:*)', bash(command)), true))
    assert.ok(ms < 500, `${command.slice(0, 12)}: ${Math.round(ms)} ms`)
  }
  const named = { name: 'subagent', arguments: { name: `a${marks(MiB)}` } }
  const ms = millisecondsOf(() => {
    assert.equal(matches('Agent(zz)', named), true)
    assert.equal(matches('Skill(zz)', { ...named, name: 'skill' }), true)
    assert.equal(matches('Read(/zz)', read(`/${marks(8000)}`)), true)
  })
  assert.ok(ms < 500, `names: ${Math.round(ms)} ms`)
  // The limit is a run of 32.
  for (const wrap of [(text) => `echo ${text}`, (text) => `$(echo ${text})`]) {
    check('Bash(zz:*)', (length) => bash(wrap(`a${marks(length)}`)), { yes: [34], no: [2, 32] })
  }
})

test('a wrapper named by its path leads to the command it runs', () => {
  check('Bash(rm:*)', bash, {
    yes: [
      '/usr/bin/env rm x', '/usr/bin/env -i A=1 rm x', '/usr/bin/timeout 5 rm x', 'ls | /usr/bin/xargs rm x', '/usr/bin/nice -n 5 rm x', '"/usr/bin/env" rm x',
      '../bin/sudo /usr/bin/env rm x', '$D/env foo rm x',
    ],
    // A program that is itself named by its path stays a documented limit.
    no: ['/usr/bin/env ls rm', '/usr/bin/timeout 5 ls', '/usr/bin/envy rm x', '/bin/rm x'],
  })
})

test('quotes in a rule mean what they mean in a command', () => {
  check('Bash(npm run "build:prod")', bash, { yes: ['npm run build:prod', "npm run 'build:prod'", 'npm run "build:prod"', '(npm run build:prod)'], no: ['npm run build', 'npm run build:prod x'] })
  check('Bash(rm -rf "dist")', bash, { yes: ["rm -rf 'dist'", 'rm -rf dist', '>f rm -rf d"is"t'], no: ['rm -rf dist2', 'rm -rf'] })
  check('Bash(git push "--force":*)', bash, { yes: ['git push --force origin', 'git push "--force"'], no: ['git push origin', 'git push --forced'] })
  check('Bash("git push:*")', bash, { yes: ['git push origin', '$(git push)'], no: ['git pull'] })
  check("Bash(cd 'a b' && rm:*)", bash, { yes: ['cd "a b" && rm x'], no: ['cd "a b" && ls'] })
  check('Bash(echo "a\\"b")', bash, { yes: ["2>f echo 'a\"b'"], no: ['echo a'] })
})

test('a variable that may be empty and a brace list do not hide the words of a rule', () => {
  check('Bash(git push:*)', bash, {
    yes: ['git $OPTS push origin', 'git "$OPTS" push', 'git "$@" push', 'sudo -u $U git $1 push', 'A="b $X c" git $Y push', 'git {push,origin}', 'git {push,"a b"}'],
    no: ['git $OPTS status', 'git -C "$DIR" status && echo "ready to push"', 'git log $RANGE | grep push', 'echo {git,push}', "awk '{print $1, $2}' f"],
  })
  check('Bash(npm test)', bash, { yes: ['npm test $ARGS', 'npm test "$ARGS"', 'npm test$X'], no: ['npm test x$ARGS', 'npm $CMD'] })
  check('Bash(rm:*)', bash, {
    yes: ['F=-lc; bash $F "rm x"', 'F=c; bash -l$F "rm x"', 'bash {-c,"ls; rm x"}', '{rm,x}', 'sudo {rm,x}'],
    no: ['bash run.sh "$HOME"', 'echo $HOME rm', 'F=-lc; bash $F "rmdir x"'],
  })
})

test('env splits the value of its option in words', () => {
  check('Bash(rm:*)', bash, {
    yes: [
      "env -S'rm x'", 'env -Srm x', "env -iS'rm x'", "env -S 'rm x'", "env --split-string='rm x'", "env --split-string 'rm x'", "/usr/bin/env -S'A=1 rm x'", "env -S'-i rm x'",
      "env -S'\"rm\" x'", "env -S'rm\\_x'", `env -S'A="b c" rm x'`, `env -i -Srm ${'x '.repeat(300)}`,
      "eval env -S'rm x'", "$(env -iS'rm x')",
    ],
    no: ["env -S'ls x'", "env --split-string='rmdir x'", 'sudo -S ls'],
  })
  const ms = millisecondsOf(() => matches('Bash(zz:*)', bash('env -i -Senv '.repeat(80000))))
  assert.ok(ms < 1000, `${Math.round(ms)} ms`)
})

test('an address in a commit trailer is no redirection', () => {
  const address = `<a.b${'@'}example.org>`
  const commit = (trailer) => `git commit -m "$(cat <<'EOF'\nThe git part\n\n${trailer}\n${'words '.repeat(60)}\nready to push\nEOF\n)"`
  check('Bash(git push:*)', bash, {
    yes: [commit('see >x'), commit('git push')],
    no: [commit(`Co-Authored-By: A B ${address}`), commit(`Signed-off-by: A ${address} \nCo-Authored-By: B ${address}`)],
  })
  // Here the signs do redirect, and the second target is long.
  check('Bash(git push:*)', bash, { yes: [`$(git <a@b> ${'x'.repeat(300)} push)`, `$(git <a@b>\\\n${'x'.repeat(300)} push)`, `$(git <a@b>"${'x '.repeat(200)}" push)`] })
})

test('a megabyte of text against 500 rules stays within the budget', () => {
  const MiB = 1024 * 1024
  const rules = Array.from({ length: 500 }, (_, i) => rulesOf(`Bash(git "push${i}":*)`)[0])
  for (const unit of ['g', 'git ', '"g" ', 'git >', 'git $x {a,b};', 'a;']) {
    const ms = millisecondsOf(() => matchPermissions({ deny: rules, ask: [] }, bash(unit.repeat(MiB / unit.length)), CTX))
    assert.ok(ms < 1000, `${unit}: ${Math.round(ms)} ms`)
  }
  // A long file written by a here-document is ordinary.
  const note = `cat > notes.md <<'EOF'\n${'some words of a longer note, git and more.\n'.repeat(1500)}EOF\nls`
  assert.equal(matchPermissions({ deny: rules, ask: [] }, bash(note), CTX), null)
})
