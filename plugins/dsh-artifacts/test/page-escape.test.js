import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildPage } from '../src/page.js'

const decode = (text) => text.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
/** What a browser reads from the attribute: all up to the next double quote. */
const innerOf = (page) => decode(/ srcdoc="([^"]*)"/.exec(page)[1])
const restOf = (page) => page.replace(/ srcdoc="[^"]*"/, '')
const EMPTY = restOf(buildPage({ title: 'A', html: '' }))
/** What stands before the artifact: our doctype and our script. */
const BEFORE = innerOf(buildPage({ title: 'A', html: '' }))

const PAGES = {
  'closing tags': '</iframe></body></html><script>top.x</script>',
  comments: '<!-- --> <!-- " --!> <![CDATA[ ]]> -->',
  quotes: `" onload="alert(1)" ' \` '>`,
  entities: '&quot; &amp;quot; &#34; &#x22; &QUOT; &amp;amp; & &lt;',
  'a second doctype': '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 3.2//EN"><html>',
  'another policy': '<meta http-equiv="Content-Security-Policy" content="default-src *">',
  'line ends and hidden characters': 'a\r\nb\rc\u2028\u202e\ufeff\u0001\t',
  'patterns of a replacement': '$& $1 $$ $` $\'',
  'characters beyond 16 bits': '😀𝒳é',
  empty: '',
}

for (const [what, html] of Object.entries(PAGES)) {
  test(`PG-7 and PG-9: ${what} stay in the frame, unchanged`, () => {
    const page = buildPage({ title: 'A', html })
    assert.ok(BEFORE.startsWith('<!doctype html><script>'))
    assert.equal(innerOf(page), BEFORE + html)
    assert.equal(restOf(page), EMPTY)
  })
}

test('PG-8: a title is text', () => {
  const title = '</title><script>x</script> "\'& <b>'
  const page = restOf(buildPage({ title, html: '' }))
  const shown = '&lt;/title&gt;&lt;script&gt;x&lt;/script&gt; &quot;\'&amp; &lt;b&gt;'
  assert.ok(page.includes(`<title>${shown}</title>`))
  assert.ok(page.includes(`<bdi>${shown}</bdi>`))
  assert.equal(page.replaceAll(shown, 'A'), EMPTY)
})

test('a title cannot bring in a part of the page', () => {
  const page = buildPage({ title: '$& srcdoc=', html: '<p>' })
  assert.ok(page.includes('<title>$&amp; srcdoc=</title>'))
  assert.equal(innerOf(page), `${BEFORE}<p>`)
})
