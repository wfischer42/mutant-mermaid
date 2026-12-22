import type { Point } from '../../core/geometry.ts'
import type { Score } from '../systems/cld-score.ts'
import type { Direction } from './model.ts'
import type { Box } from './shapes.ts'

export { compareScores, formatScore, type Score } from '../systems/cld-score.ts'

/**
 * How hard a laid-out flowchart is to read, from its geometry as drawn. Layouts compare by tiers,
 * not a weighted sum: a worse value in an earlier tier always loses (see `compareScores`).
 *
 * - Tier 1, what misleads a reader: edges through nodes they don't connect, edges running on top
 *   of each other, edge labels on nodes, labels or other edges, edges over a subgraph's title,
 *   edges leaving a subgraph that holds both their ends, edges cutting through a subgraph that
 *   holds neither.
 * - Tier 2, what clutters: crossings, bends, edge ends crowded on one side of a node, edges
 *   running against the diagram's direction.
 * - Tier 3, tie-breakers in 5% steps: area, total edge length, how far from square.
 */

export interface GeoNode {
  id: string
  box: Box
  /** The innermost subgraph holding it, or null at the top level. */
  parent: string | null
}

export interface GeoCluster extends GeoNode {
  /** Where its title is drawn, or null when it has none. */
  title: Box | null
}

export interface GeoEdge {
  /** A node's or a subgraph's id. */
  from: string
  to: string
  /** The route's corners, from the source's outline to the target's. */
  route: Point[]
  /**
   * The line as drawn, sampled along its curves: jogs and corners are smoothed, so it can pass
   * where the route doesn't.
   */
  line: Point[]
  label: Box | null
}

export interface FlowGeometry {
  direction: Direction
  nodes: GeoNode[]
  clusters: GeoCluster[]
  edges: GeoEdge[]
}

/** Inset from a node's box before an edge counts as passing through it. */
const INSET = 2
/** Edges sharing a line for longer than this run on top of each other. */
const OVERLAP = 8
/** Parallel segments closer than this read as one line. */
const SAME_LINE = 4
/** A crossing this close to an edge's ends is where it meets its node, not a crossing. */
const AT_END = 6
/** Distinct edge ends closer than this on one side of a node crowd it. */
const CROWD = 16
/** A segment running back further than this goes against the flow. */
const BACKWARD = 8

interface Seg {
  a: Point
  b: Point
}

function segments(points: Point[]): Seg[] {
  return points.slice(1).map((b, i) => ({ a: points[i], b }))
}

function shrink({ box, by }: { box: Box; by: number }): Box {
  return { x: box.x + by, y: box.y + by, w: box.w - by * 2, h: box.h - by * 2 }
}

/** Whether a segment passes through the inside of a box (Liang–Barsky clipping). */
function segHitsBox({ seg, box }: { seg: Seg; box: Box }): boolean {
  if (box.w <= 0 || box.h <= 0) return false
  const dx = seg.b.x - seg.a.x
  const dy = seg.b.y - seg.a.y
  const edges: [number, number][] = [
    [-dx, seg.a.x - box.x],
    [dx, box.x + box.w - seg.a.x],
    [-dy, seg.a.y - box.y],
    [dy, box.y + box.h - seg.a.y],
  ]
  let t0 = 0
  let t1 = 1
  for (const [p, q] of edges) {
    if (p === 0 && q <= 0) return false
    if (p === 0) continue
    const t = q / p
    if (p < 0) t0 = Math.max(t0, t)
    else t1 = Math.min(t1, t)
  }
  return t1 - t0 > 1e-9
}

export function lineHitsBox({ line, box }: { line: Point[]; box: Box }): boolean {
  return segments(line).some((seg) => segHitsBox({ seg, box }))
}

function boxesOverlap({ a, b }: { a: Box; b: Box }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function cross({ u, v }: { u: Point; v: Point }): number {
  return u.x * v.y - u.y * v.x
}

function sub({ p, q }: { p: Point; q: Point }): Point {
  return { x: p.x - q.x, y: p.y - q.y }
}

/** Where two segments cross, when they do and aren't parallel. */
function segCross({ s, t }: { s: Seg; t: Seg }): Point | null {
  const r = sub({ p: s.b, q: s.a })
  const d = sub({ p: t.b, q: t.a })
  const den = cross({ u: r, v: d })
  if (Math.abs(den) < 1e-9) return null
  const w = sub({ p: t.a, q: s.a })
  const u = cross({ u: w, v: d }) / den
  const v = cross({ u: w, v: r }) / den
  const inside = u >= 0 && u <= 1 && v >= 0 && v <= 1
  return inside ? { x: s.a.x + r.x * u, y: s.a.y + r.y * u } : null
}

/** How long two segments run along one line together. */
function sharedLength({ s, t }: { s: Seg; t: Seg }): number {
  const r = sub({ p: s.b, q: s.a })
  const len = Math.hypot(r.x, r.y)
  if (len < 1e-9) return 0
  const off = (p: Point) => Math.abs(cross({ u: r, v: sub({ p, q: s.a }) })) / len
  if (off(t.a) > SAME_LINE || off(t.b) > SAME_LINE) return 0
  const along = (p: Point) => ((p.x - s.a.x) * r.x + (p.y - s.a.y) * r.y) / len
  const [lo, hi] = [along(t.a), along(t.b)].sort((x, y) => x - y)
  return Math.max(0, Math.min(len, hi) - Math.max(0, lo))
}

function distance({ p, q }: { p: Point; q: Point }): number {
  return Math.hypot(p.x - q.x, p.y - q.y)
}

function ends(edge: GeoEdge): Point[] {
  return edge.line.length ? [edge.line[0], edge.line[edge.line.length - 1]] : []
}

/** Every pair of edges, each once. */
function pairs(edges: GeoEdge[]): [GeoEdge, GeoEdge][] {
  return edges.flatMap((a, i) => edges.slice(i + 1).map((b): [GeoEdge, GeoEdge] => [a, b]))
}

/** Edges passing through a node they don't connect, counted per edge and node. */
function through(geo: FlowGeometry): number {
  return geo.edges.reduce((sum, e) => {
    const others = geo.nodes.filter((n) => n.id !== e.from && n.id !== e.to)
    return sum + others.filter((n) => lineHitsBox({ line: e.line, box: shrink({ box: n.box, by: INSET }) })).length
  }, 0)
}

/** Whether two edges fan out of one node or into one, where sharing a trunk reads fine. */
function fanned([a, b]: [GeoEdge, GeoEdge]): boolean {
  return a.from === b.from || a.to === b.to
}

/** Pairs of edges running on top of each other, other than a fan sharing its trunk. */
function overlaps(geo: FlowGeometry): number {
  return pairs(geo.edges).filter((pair) => {
    if (fanned(pair)) return false
    const [a, b] = pair.map((e) => segments(e.line))
    const shared = a.reduce((sum, s) => sum + b.reduce((acc, t) => acc + sharedLength({ s, t }), 0), 0)
    return shared > OVERLAP
  }).length
}

/** Edge labels on a node, on another label or across another edge: one per thing covered. */
function covered(geo: FlowGeometry): number {
  return geo.edges.reduce((sum, e, i) => {
    const label = e.label
    if (!label) return sum
    const nodes = geo.nodes.filter((n) => boxesOverlap({ a: label, b: n.box })).length
    const labels = geo.edges.filter((o, j) => j > i && o.label && boxesOverlap({ a: label, b: o.label })).length
    const lines = geo.edges.filter((o) => o !== e && lineHitsBox({ line: o.line, box: label })).length
    return sum + nodes + labels + lines
  }, 0)
}

/** Edges drawn over a subgraph's title, per edge and title. */
function titles(geo: FlowGeometry): number {
  return geo.clusters.reduce((sum, c) => {
    const title = c.title
    if (!title) return sum
    return sum + geo.edges.filter((e) => lineHitsBox({ line: e.line, box: title })).length
  }, 0)
}

/** The subgraphs holding a node or subgraph, innermost first; a subgraph doesn't hold itself. */
function holders({ geo, id }: { geo: FlowGeometry; id: string }): string[] {
  const parentOf = new Map([...geo.nodes, ...geo.clusters].map((x) => [x.id, x.parent]))
  const out: string[] = []
  for (let p = parentOf.get(id) ?? null; p; p = parentOf.get(p) ?? null) out.push(p)
  return out
}

function outside({ p, box }: { p: Point; box: Box }): boolean {
  return p.x < box.x - 1 || p.x > box.x + box.w + 1 || p.y < box.y - 1 || p.y > box.y + box.h + 1
}

/** Edges that leave a subgraph holding both their ends. */
function escapes(geo: FlowGeometry): number {
  const boxOf = new Map(geo.clusters.map((c) => [c.id, c.box]))
  return geo.edges.filter((e) => {
    const into = new Set(holders({ geo, id: e.to }))
    const shared = holders({ geo, id: e.from }).filter((c) => into.has(c))
    return shared.some((c) => {
      const box = boxOf.get(c)
      return box !== undefined && e.line.some((p) => outside({ p, box }))
    })
  }).length
}

/** Edges cutting through a subgraph that holds neither end, per edge and subgraph. */
function trespass(geo: FlowGeometry): number {
  return geo.edges.reduce((sum, e) => {
    const own = new Set([e.from, e.to, ...holders({ geo, id: e.from }), ...holders({ geo, id: e.to })])
    const foreign = geo.clusters.filter((c) => !own.has(c.id))
    return sum + foreign.filter((c) => lineHitsBox({ line: e.line, box: shrink({ box: c.box, by: INSET }) })).length
  }, 0)
}

/** Where two edges cross, away from their ends; a crossing at a corner is found once. */
function crossingsOf([a, b]: [GeoEdge, GeoEdge]): number {
  const tips = [...ends(a), ...ends(b)]
  const found = segments(a.line).flatMap((s) =>
    segments(b.line).flatMap((t) => segCross({ s, t }) ?? []),
  )
  const away = found.filter((p) => tips.every((q) => distance({ p, q }) > AT_END))
  return away.filter((p, i) => away.findIndex((q) => distance({ p, q }) < 1) === i).length
}

function crossings(geo: FlowGeometry): number {
  return pairs(geo.edges).reduce((sum, pair) => sum + crossingsOf(pair), 0)
}

function bends(geo: FlowGeometry): number {
  return geo.edges.reduce((sum, e) => sum + Math.max(0, e.route.length - 2), 0)
}

type Side = 'top' | 'bottom' | 'left' | 'right'

/** The side of a box a point sits nearest, and where along that side. */
function sideOf({ p, box }: { p: Point; box: Box }): { side: Side; at: number } {
  const gaps: [Side, number, number][] = [
    ['top', Math.abs(p.y - box.y), p.x],
    ['bottom', Math.abs(p.y - box.y - box.h), p.x],
    ['left', Math.abs(p.x - box.x), p.y],
    ['right', Math.abs(p.x - box.x - box.w), p.y],
  ]
  const [side, , at] = gaps.reduce((best, g) => (g[1] < best[1] ? g : best))
  return { side, at }
}

/** Neighbouring edge ends on one side of a node closer than CROWD; ends at one point merge. */
function crowdedAt({ node, edges }: { node: GeoNode; edges: GeoEdge[] }): number {
  const spots = edges.flatMap((e) => [
    ...(e.from === node.id && e.route.length ? [e.route[0]] : []),
    ...(e.to === node.id && e.route.length ? [e.route[e.route.length - 1]] : []),
  ])
  const bySide = new Map<Side, number[]>()
  for (const p of spots) {
    const { side, at } = sideOf({ p, box: node.box })
    bySide.set(side, [...(bySide.get(side) ?? []), at])
  }
  let crowded = 0
  for (const list of bySide.values()) {
    const sorted = list.sort((x, y) => x - y)
    crowded += sorted.slice(1).filter((v, i) => v - sorted[i] > 1 && v - sorted[i] < CROWD).length
  }
  return crowded
}

function crowded(geo: FlowGeometry): number {
  return geo.nodes.reduce((sum, node) => sum + crowdedAt({ node, edges: geo.edges }), 0)
}

const FLOW: Record<Direction, Point> = {
  TB: { x: 0, y: 1 },
  BT: { x: 0, y: -1 },
  LR: { x: 1, y: 0 },
  RL: { x: -1, y: 0 },
}

/** Edges with a stretch running back against the diagram's direction. */
function against(geo: FlowGeometry): number {
  const d = FLOW[geo.direction]
  return geo.edges.filter((e) =>
    segments(e.route).some(({ a, b }) => (b.x - a.x) * d.x + (b.y - a.y) * d.y < -BACKWARD),
  ).length
}

/** Rounds a positive quantity to 5% steps, so tiny differences don't decide anything. */
function steps(value: number): number {
  return value > 0 ? Math.round(Math.log(value) / Math.log(1.05)) : 0
}

/** The extent of everything drawn: nodes, subgraphs, routes and labels. */
function extent(geo: FlowGeometry): { w: number; h: number } {
  const corners = (b: Box): Point[] => [b, { x: b.x + b.w, y: b.y + b.h }]
  const points = [
    ...geo.nodes.flatMap((n) => corners(n.box)),
    ...geo.clusters.flatMap((c) => corners(c.box)),
    ...geo.edges.flatMap((e) => [...e.line, ...(e.label ? corners(e.label) : [])]),
  ]
  if (!points.length) return { w: 0, h: 0 }
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }
}

function length(geo: FlowGeometry): number {
  return geo.edges.reduce(
    (sum, e) => sum + segments(e.line).reduce((acc, s) => acc + distance({ p: s.a, q: s.b }), 0),
    0,
  )
}

/** The tiers, in order: names of the measures each holds (see the file's doc comment). */
export const TIERS = [
  ['through', 'overlaps', 'covered', 'titles', 'escapes', 'trespass'],
  ['crossings', 'bends', 'crowded', 'against'],
  ['area', 'length', 'aspect'],
] as const

/** Scores a laid-out flowchart: lower is better, tier by tier. */
export function scoreFlow(geo: FlowGeometry): Score {
  const { w, h } = extent(geo)
  const measures: Record<string, number> = {
    through: through(geo),
    overlaps: overlaps(geo),
    covered: covered(geo),
    titles: titles(geo),
    escapes: escapes(geo),
    trespass: trespass(geo),
    crossings: crossings(geo),
    bends: bends(geo),
    crowded: crowded(geo),
    against: against(geo),
    area: steps(w * h),
    length: steps(length(geo)),
    aspect: steps(Math.max(w, h, 1) / Math.max(Math.min(w, h), 1)),
  }
  return { tiers: TIERS.map((tier) => tier.map((k) => measures[k] ?? 0)), measures }
}
