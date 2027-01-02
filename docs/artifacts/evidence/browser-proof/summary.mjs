// Joins the measuring plugin's result with the packet log and prints one table. node summary.mjs result.json packets.txt
import fs from 'node:fs'
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), packets = fs.existsSync(process.argv[3] ?? '') ? fs.readFileSync(process.argv[3], 'utf8') : ''
const line = (...a) => console.log(a.join(' | '))
for (const n of r.notes) line('NOTE', n)
for (const [m, o] of Object.entries(r.modes)) line('MODE', m, JSON.stringify(o))
const logged = packets.length > 0
const seen = (c, v) => v.hits || (/^lookup/.test(c) ? packets.includes(v.name) : /^direct/.test(c) ? packets.includes(v.testnet + '.') : false)
for (const pair of ['', '-hints']) for (const [k, held] of Object.entries(r.cases ?? {})) {
  const [m, c] = k.split('/'); if (m !== 'held' + pair) continue
  const control = r.cases[`control${pair}/${c}`]
  const verdict = !control.ran || !held.ran ? 'no proof: page did not run' : /^(lookup|direct)/.test(c) && !logged ? 'not measured: no packet log'
    : seen(c, held) ? 'OPEN' : seen(c, control) ? 'closed' : 'no proof: control did not arrive'
  line('CASE' + pair.toUpperCase(), c, verdict)
}
for (const [m, d] of Object.entries(r.downloads ?? {})) line('DOWNLOAD', m, JSON.stringify(d))
line('FILE-CONTROL', r.fileControl); line('WITHOUT-SANDBOX', JSON.stringify(r.withoutSandbox)); line('OUTPUT-FOLDER-LINK', JSON.stringify(r.outputFolderIsLink))
for (const [m, d] of Object.entries(r.decisions ?? {})) for (const [k, n] of Object.entries(d)) if (!/browser-proof\.invalid|192\.0\.2\./.test(k)) line('FILTER', m, k, n)
line('DONE', r.done === true)
if (!r.done) process.exitCode = 1
