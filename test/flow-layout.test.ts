import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Point } from '../src/core/geometry.ts'
import { curve } from '../src/diagrams/flow/route.ts'
import {
  compareScores,
  type FlowGeometry,
  type GeoEdge,
  lineHitsBox,
  scoreFlow,
} from '../src/diagrams/flow/score.ts'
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

function edge({ from, to, points }: { from: string; to: string; points: Point[] }): GeoEdge {
  return { from, to, route: points, line: points, label: null }
}

function node({ id, y, x = 0 }: { id: string; y: number; x?: number }) {
  return { id, box: { x, y, w: 80, h: 40 }, parent: null }
}

/** A, B and C stacked top to bottom with D beside B; A links to C and B, B to D. */
function stack(ac: Point[]): FlowGeometry {
  return {
    direction: 'TB',
    nodes: [node({ id: 'A', y: 0 }), node({ id: 'B', y: 100 }), node({ id: 'C', y: 200 }), node({ id: 'D', y: 100, x: 200 })],
    clusters: [],
    edges: [
      edge({ from: 'A', to: 'C', points: ac }),
      edge({ from: 'A', to: 'B', points: [{ x: 30, y: 40 }, { x: 30, y: 100 }] }),
      edge({ from: 'B', to: 'D', points: [{ x: 80, y: 120 }, { x: 200, y: 120 }] }),
    ],
  }
}

/** An edge between two nodes along a line clear of everything else. */
function aside({ from, to }: { from: string; to: string }): GeoEdge {
  return edge({ from, to, points: [{ x: 300, y: 0 }, { x: 300, y: 100 }] })
}

const straight = stack([{ x: 50, y: 40 }, { x: 50, y: 200 }])
const around = stack([
  { x: 70, y: 40 },
  { x: 70, y: 60 },
  { x: 120, y: 60 },
  { x: 120, y: 180 },
  { x: 70, y: 180 },
  { x: 70, y: 200 },
])

describe('curved edges', () => {
  it('tightens a bend that would cut across a box', () => {
    const route = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }]
    const box = { x: 100, y: 12, w: 85, h: 60 }
    expect(lineHitsBox({ line: curve(route).line, box })).toBe(true)
    expect(lineHitsBox({ line: curve(route, [box]).line, box })).toBe(false)
  })
})

describe('flowchart layout score', () => {
  it('counts an edge through a node it does not connect', () => {
    expect(scoreFlow(straight).measures.through).toBe(1)
    expect(scoreFlow(around).measures.through).toBe(0)
  })

  it('ranks the detour round the node above the short line through it, despite its bends and crossing', () => {
    const fixed = scoreFlow(around)
    expect(fixed.measures.bends).toBeGreaterThan(scoreFlow(straight).measures.bends)
    expect(fixed.measures.crossings).toBe(1)
    expect(compareScores(fixed, scoreFlow(straight))).toBeLessThan(0)
  })

  it('counts edges on top of each other unless they fan from one node', () => {
    const doubled = [aside({ from: 'A', to: 'B' }), aside({ from: 'C', to: 'D' })]
    const fan = [aside({ from: 'A', to: 'B' }), aside({ from: 'A', to: 'D' })]
    expect(scoreFlow({ ...straight, edges: doubled }).measures.overlaps).toBe(1)
    expect(scoreFlow({ ...straight, edges: fan }).measures.overlaps).toBe(0)
  })

  it('counts an edge cutting through a subgraph that holds neither of its ends', () => {
    const panel = { id: 'S', box: { x: -20, y: 80, w: 120, h: 80 }, parent: null, title: null }
    const nodes = straight.nodes.map((n) => (n.id === 'B' ? { ...n, parent: 'S' } : n))
    const geo = { ...straight, nodes, clusters: [panel] }
    expect(scoreFlow({ ...geo, edges: straight.edges.slice(0, 1) }).measures.trespass).toBe(1)
    expect(scoreFlow({ ...geo, edges: straight.edges.slice(1) }).measures.trespass).toBe(0)
  })
})
