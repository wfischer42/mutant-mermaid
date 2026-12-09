/**
 * Times render() in-process, so the numbers are layout and drawing alone, without CLI startup or
 * PNG rasterizing. Every case renders once cold (which also hashes its SVG), then `--runs` rounds
 * over all cases (default 5, 2 with --cld); interleaving the rounds spreads any drift in machine
 * speed evenly across cases. The table shows the median and the slowest run, slowest cases
 * first, with any spans the code marked (see core/profile.ts).
 *
 *   pnpm bench                  every example in examples/
 *   pnpm bench cld --runs 20    only cases whose name contains "cld"
 *   pnpm bench --cld            the fixed CLD layout set instead: test/fixtures/cld plus seeded
 *                               random diagrams of 6 to 20 variables
 *   pnpm bench --json           machine-readable rows
 *   pnpm bench --budget 250     exit 1 when any case's median passes 250 ms
 *
 * Hill-climbing speed, one change at a time:
 *
 *   pnpm bench --cld --save     on unchanged code: write .bench/cld.json (medians, total, hashes)
 *   pnpm bench:profile ...      find the hot spot; make one change
 *   pnpm bench --cld --compare  % change per case and in total against the baseline; changes
 *                               within the noise show as ~. Exits 1 if any case's SVG differs
 *                               from the baseline, unless --allow-changes.
 *
 * Keep the change if the total improved past its noise and the output is the same, then --save
 * again as the new baseline; otherwise revert it. A change counts as noise below a floor in %:
 * `--noise-total 1` for the total, `--noise-case 10` per case; the spread between runs raises
 * either when wider. --save and --compare also work with
 * filters, and on the examples (.bench/examples.json).
 *
 * For a CPU profile to open in Chrome DevTools or speedscope: `pnpm bench:profile cld-city`, which
 * writes profiles/*.cpuprofile (add --cld for the layout set).
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomCld } from '../gallery/random-cld.ts'
import { profiling } from '../src/core/profile.ts'
const importing = performance.now()
const { detect, render } = await import('../src/node.ts')
const imported = performance.now() - importing

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}
const valued = new Set(['--runs', '--budget', '--noise-total', '--noise-case'].flatMap((name) => [name, flag(name)]))
const filters = args.filter((a) => !a.startsWith('--') && !valued.has(a))
const cld = args.includes('--cld')
const runs = Number(flag('--runs') ?? (cld ? 2 : 5))
const budget = flag('--budget') ? Number(flag('--budget')) : undefined
const noiseTotal = Number(flag('--noise-total') ?? 1)
const noiseCase = Number(flag('--noise-case') ?? 10)
const json = args.includes('--json')
const baselineFile = join(root, '.bench', `${cld ? 'cld' : 'examples'}.json`)

interface Case {
  name: string
  source: string
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return walk(path)
    return path.endsWith('.mmd') ? [path] : []
  })
}

function exampleCases(): Case[] {
  const dir = join(root, 'examples')
  return walk(dir)
    .map((file) => ({ name: relative(dir, file).replace(/\.mmd$/, ''), source: readFileSync(file, 'utf8') }))
    .filter((c) => detect(c.source))
}

/**
 * The layout cases of `pnpm cld:sweep` (fixtures, then random diagrams from the same generator
 * with one cross-link), with fewer random ones but larger, so the set shows how time grows with
 * size while a round stays near two minutes.
 */
function cldCases(): Case[] {
  const dir = join(root, 'test/fixtures/cld')
  const fixtures = readdirSync(dir)
    .filter((f) => f.endsWith('.mmd'))
    .sort()
    .map((f) => ({ name: f.replace(/\.mmd$/, ''), source: readFileSync(join(dir, f), 'utf8') }))
  const sizes = [6, 6, 8, 8, 10, 10, 12, 12, 16, 20]
  const random = sizes.map((nodes, i) => {
    const seed = i > 0 && sizes[i - 1] === nodes ? 2 : 1
    return { name: `random-${nodes}-${seed}`, source: randomCld({ nodes, seed, extra: 1 }) }
  })
  return [...fixtures, ...random]
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
/** How far apart the runs were, as a share of their median: this case's own noise. */
const spreadOf = (xs: number[]) => (Math.max(...xs) - Math.min(...xs)) / median(xs)

interface Row {
  case: string
  /** The first, cold render: what a host that renders once pays. */
  first: number
  median: number
  max: number
  spread: number
  /** Of the SVG, to tell whether a change altered the output. */
  hash: string
  spans: Record<string, number>
}

interface Timed extends Case {
  first: number
  hash: string
  times: number[]
  spans: Record<string, number[]>
}

/** Renders each case once, cold, and hashes its SVG; drops (and reports) cases that throw. */
async function coldPass(cases: Case[]): Promise<Timed[]> {
  const timed: Timed[] = []
  for (const c of cases) {
    try {
      const started = performance.now()
      const { svg } = await render(c.source)
      const first = performance.now() - started
      const hash = createHash('sha256').update(svg).digest('hex').slice(0, 16)
      timed.push({ ...c, first, hash, times: [], spans: {} })
    } catch (error) {
      console.error(`${c.name}: ${error instanceof Error ? error.message : error}`)
    }
  }
  return timed
}

/** Times one render of every case, adding to each case's runs; returns the round's total. */
async function round(timed: Timed[]): Promise<number> {
  let total = 0
  for (const t of timed) {
    const started = performance.now()
    const { totals } = await profiling(() => render(t.source))
    const ms = performance.now() - started
    t.times.push(ms)
    total += ms
    for (const [name, spent] of Object.entries(totals)) (t.spans[name] ??= []).push(spent)
  }
  return total
}

function toRow(t: Timed): Row {
  return {
    case: t.name,
    first: t.first,
    median: median(t.times),
    max: Math.max(...t.times),
    spread: spreadOf(t.times),
    hash: t.hash,
    spans: Object.fromEntries(Object.entries(t.spans).map(([name, ms]) => [name, median(ms)])),
  }
}

interface Baseline {
  runs: number
  total: number
  /** Spread of the per-round totals, as a share of their median: the total's own noise. */
  totalSpread: number
  cases: Record<string, { median: number; spread: number; hash: string }>
}

function printTable(rows: Row[]) {
  const width = Math.max(...rows.map((r) => r.case.length), 4)
  console.log(`${'case'.padEnd(width)}   first  median     max  spans`)
  for (const r of rows) {
    const spans = Object.entries(r.spans)
      .sort((a, b) => b[1] - a[1])
      .map(([name, ms]) => `${name} ${ms.toFixed(1)}`)
      .join(', ')
    console.log(
      `${r.case.padEnd(width)}  ${r.first.toFixed(1).padStart(6)}  ${r.median.toFixed(1).padStart(6)}  ${r.max.toFixed(1).padStart(6)}  ${spans}`,
    )
  }
}

/** `-4.2%` when the change passes the noise threshold (a %), else `~-1.2%`. */
function change({ before, after, threshold }: { before: number; after: number; threshold: number }): string {
  const pct = ((after - before) / before) * 100
  const text = `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`
  return Math.abs(pct) > threshold ? text : `~${text}`
}

/** Prints % change per case and in total; returns the cases whose SVG differs from the baseline. */
function compare({ rows, base, totalSpread }: { rows: Row[]; base: Baseline; totalSpread: number }): string[] {
  const shared = rows.filter((r) => base.cases[r.case])
  const width = Math.max(...shared.map((r) => r.case.length), 4)
  console.log(`${'case'.padEnd(width)}    base     now   change  noise`)
  for (const r of shared) {
    const b = base.cases[r.case]
    const threshold = Math.max(noiseCase, b.spread * 100, r.spread * 100)
    const output = b.hash === r.hash ? '' : '  OUTPUT CHANGED'
    const pct = change({ before: b.median, after: r.median, threshold }).padStart(7)
    console.log(
      `${r.case.padEnd(width)}  ${b.median.toFixed(1).padStart(6)}  ${r.median.toFixed(1).padStart(6)}  ${pct}  ${threshold.toFixed(1).padStart(4)}%${output}`,
    )
  }
  const before = shared.reduce((sum, r) => sum + base.cases[r.case].median, 0)
  const after = shared.reduce((sum, r) => sum + r.median, 0)
  const threshold = Math.max(noiseTotal, base.totalSpread * 100, totalSpread * 100)
  console.log(
    `\nTotal of ${shared.length} cases: ${before.toFixed(0)} → ${after.toFixed(0)} ms, ${change({ before, after, threshold })} (noise ${threshold.toFixed(1)}%)`,
  )
  const missing = Object.keys(base.cases).filter((name) => !rows.some((r) => r.case === name))
  if (missing.length) console.log(`In the baseline but not run: ${missing.join(', ')}`)
  return shared.filter((r) => base.cases[r.case].hash !== r.hash).map((r) => r.case)
}

function readBaseline(): Baseline {
  if (!existsSync(baselineFile)) {
    console.error(`No baseline at ${relative(root, baselineFile)}: run with --save first, on the code to compare against.`)
    process.exit(1)
  }
  return JSON.parse(readFileSync(baselineFile, 'utf8'))
}

function save({ rows, totalSpread }: { rows: Row[]; totalSpread: number }) {
  const baseline: Baseline = {
    runs,
    total: rows.reduce((sum, r) => sum + r.median, 0),
    totalSpread,
    cases: Object.fromEntries(rows.map((r) => [r.case, { median: r.median, spread: r.spread, hash: r.hash }])),
  }
  mkdirSync(dirname(baselineFile), { recursive: true })
  writeFileSync(baselineFile, JSON.stringify(baseline, null, 2) + '\n')
  console.log(`Saved the baseline to ${relative(root, baselineFile)}`)
}

/** Exits 1 when any case's SVG changed, unless --allow-changes. */
function checkOutput(changed: string[]) {
  if (!changed.length) return
  console.error(`\nThe output changed for ${changed.length} case(s): ${changed.join(', ')}`)
  if (args.includes('--allow-changes')) return
  console.error('An optimization should not change the output. Pass --allow-changes if this one should.')
  process.exit(1)
}

const cases = (cld ? cldCases() : exampleCases()).filter((c) => !filters.length || filters.some((f) => c.name.includes(f)))
const base = args.includes('--compare') ? readBaseline() : undefined
const started = performance.now()
const timed = await coldPass(cases)
const totals: number[] = []
for (let i = 0; i < runs; i++) totals.push(await round(timed))
const totalSpread = spreadOf(totals)
const rows = timed.map(toRow).sort((a, b) => b.median - a.median)
const total = rows.reduce((sum, r) => sum + r.median, 0)

if (json) console.log(JSON.stringify(rows, null, 2))
else if (!base) printTable(rows)
const changed = base ? compare({ rows, base, totalSpread }) : []
if (!json) {
  console.log(`\n${rows.length} cases, ${total.toFixed(0)} ms total (medians of ${runs} runs; round totals spread ${(totalSpread * 100).toFixed(1)}%)`)
  console.log(`Importing took ${imported.toFixed(0)} ms (from source, through tsx); the run took ${((performance.now() - started) / 1000).toFixed(0)} s`)
}
if (args.includes('--save')) save({ rows, totalSpread })
checkOutput(changed)

const over = budget === undefined ? [] : rows.filter((r) => r.median > budget)
if (over.length) {
  console.error(`\nOver the ${budget} ms budget: ${over.map((r) => r.case).join(', ')}`)
  process.exit(1)
}
