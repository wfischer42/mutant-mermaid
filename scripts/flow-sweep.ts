/**
 * Scores flowchart layouts so changes can be compared: every case in test/fixtures/flow.
 * `pnpm flow:sweep [filter] [--json]`. Prints each case's score tiers (see
 * src/diagrams/flow/score.ts) and the totals per measure; --json prints rows to diff between runs.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { rng } from '../src/core/rng.ts'
import { textKit } from '../src/core/text.ts'
import type { Context } from '../src/core/types.ts'
import { parseFlowchart } from '../src/diagrams/flow/flowchart-parse.ts'
import { flowGeometry } from '../src/diagrams/flow/render.ts'
import { formatScore, scoreFlow, TIERS } from '../src/diagrams/flow/score.ts'
import { resolveTheme } from '../src/theme/index.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { json: { type: 'boolean' } },
})
const filter = positionals[0] ?? ''
const dir = join(import.meta.dirname, '../test/fixtures/flow')
const cases = readdirSync(dir)
  .filter((f) => f.endsWith('.mmd') && f.includes(filter))
  .sort()
  .map((f) => ({ name: f.replace(/\.mmd$/, ''), source: readFileSync(join(dir, f), 'utf8') }))

function context(): Context {
  const tokens = resolveTheme({})
  const text = textKit({ font: tokens.font.id, family: tokens.font.family, heading: tokens.font.heading.id })
  return { tokens, text, rng: rng(1), options: {} }
}

const rows: { name: string; measures: Record<string, number> }[] = []
for (const { name, source } of cases) {
  const { model } = parseFlowchart(source)
  if (!model) {
    console.error(name, 'did not parse')
    continue
  }
  const score = scoreFlow(await flowGeometry(model, context()))
  rows.push({ name, measures: score.measures })
  if (!values.json) console.log(name.padEnd(26), formatScore(score))
}

const totals: Record<string, number> = {}
for (const { measures } of rows)
  for (const [k, v] of Object.entries(measures)) totals[k] = (totals[k] ?? 0) + v

if (values.json) console.log(JSON.stringify({ cases: rows, totals }, null, 2))
else {
  console.log(`\n${rows.length} cases, totals:`)
  for (const tier of TIERS.slice(0, 2)) console.log('  ' + tier.map((k) => `${k} ${totals[k] ?? 0}`).join('  '))
}
