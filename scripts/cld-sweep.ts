/**
 * Scores causal loop layouts so engines and changes can be compared: the layout cases in
 * test/fixtures/cld, then random diagrams. `pnpm cld:sweep [--layout v2] [--random 60]`.
 * Prints each case's score tiers (see src/diagrams/systems/cld-score.ts) and per-tier totals.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { randomCld } from '../gallery/random-cld.ts'
import { render } from '../src/index.ts'

const { values } = parseArgs({ options: { layout: { type: 'string' }, random: { type: 'string', default: '60' } } })
const dir = join(import.meta.dirname, '../test/fixtures/cld')
const cases = readdirSync(dir)
  .filter((f) => f.endsWith('.mmd'))
  .sort()
  .map((f) => ({ name: f.replace(/\.mmd$/, ''), source: readFileSync(join(dir, f), 'utf8') }))
const count = Number(values.random)
for (let i = 0; i < count; i++) {
  const nodes = 5 + (i % 6)
  const seed = 1 + Math.floor(i / 6)
  cases.push({ name: `random-${nodes}-${seed}`, source: randomCld({ nodes, seed, extra: 1 }) })
}

type Measures = Record<string, number>
const TIERS = [
  ['through', 'doubled', 'crossings', 'enclosed'],
  ['unlabelled', 'noMarker', 'tight', 'lengths'],
]
const totals: Measures = {}
for (const { name, source } of cases) {
  const head = values.layout ? `---\nlayout: ${values.layout}\n---\n` : ''
  const { svg } = await render(head + source, { guides: true })
  const raw = /data-mm-score="([^"]*)"/.exec(svg)?.[1]
  if (!raw) {
    console.log(name.padEnd(24), 'no score')
    continue
  }
  const m: Measures = JSON.parse(raw.replace(/&quot;/g, '"'))
  for (const [k, v] of Object.entries(m)) if (!['spread', 'unround'].includes(k)) totals[k] = (totals[k] ?? 0) + v
  if (!name.startsWith('random')) console.log(name.padEnd(24), TIERS.map((t) => t.map((k) => m[k]).join('·')).join(' | '), `| ${m.spread}·${m.unround}`)
}
console.log(`\n${cases.length} diagrams (${count} random), totals:`)
for (const tier of TIERS) console.log('  ' + tier.map((k) => `${k} ${totals[k] ?? 0}`).join('  '))
