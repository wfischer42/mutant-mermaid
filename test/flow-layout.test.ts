import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { render } from '../src/index.ts'

const dir = join(import.meta.dirname, 'fixtures/flow')
const cases = readdirSync(dir)
  .filter((f) => f.endsWith('.mmd'))
  .sort()
  .map((f) => ({ name: f.replace(/\.mmd$/, ''), source: readFileSync(join(dir, f), 'utf8') }))

describe('flowchart layout cases', () => {
  it('has graded cases from t0 to t3 and edge cases', () => {
    for (const tier of ['t0-', 't1-', 't2-', 't3-', 'e-'])
      expect(cases.some((c) => c.name.startsWith(tier))).toBe(true)
    expect(cases.length).toBeGreaterThanOrEqual(25)
  })

  it.each(cases)('$name says what it tests and renders without diagnostics', async ({ source }) => {
    expect(source.split('\n')[0]).toMatch(/^%% \S/)
    const { svg, diagnostics } = await render(source)
    expect(diagnostics).toEqual([])
    expect(svg).toContain('<svg')
  })
})
