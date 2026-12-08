import type { Point } from '../../core/geometry.ts'
import { type Curve, curveHeading, curvePieces, curvePoint, curveSamples } from './link-arc.ts'
import { insideRow, rowCrossings } from './cld-spots.ts'
import { wrapAngle } from './vec.ts'

/**
 * How tangled a causal loop drawing is, from its exact link arcs. Drawings compare by tiers, not
 * a weighted sum: a worse value in an earlier tier always loses (see `compareScores`).
 *
 * - Tier 1, what misleads a reader: links over a dot they don't connect to, doubled lines,
 *   crossings, variables enclosed by a loop they aren't on.
 * - Tier 2, what crowds: variables with no free label slot, loops with no room for a marker,
 *   link ends meeting too tightly at a variable, links too short or too long, links running
 *   close beside each other.
 * - Tier 3, tie-breakers rounded to 5% steps: area per variable, how far loops are from round.
 */

export interface ScoreNode {
  id: string
  x: number
  y: number
  /** The dot's radius. */
  r: number
  /** The label's size; a typical one when left out. */
  label?: { w: number; h: number }
}

export interface ScoreLink {
  from: string
  to: string
  /** The whole link, dot center to dot center. */
  curve: Curve
  /** Whether the layout chose which way it bows (so bowing inward counts against it). */
  free?: boolean
  /** The hub of the clover this link is a petal of: petals of one clover may cross each other. */
  petal?: string
}

export interface Score {
  tiers: number[][]
  /** Each measure by name, for reports. */
  measures: Record<string, number>
}

/** How close to a dot a link may pass before it reads as touching it. */
const THROUGH = 2
/** Crossings this close to either link's ends are where they meet at a dot, not a crossing. */
const AT_END = 8
/** Arcs this close in center and radius lie on one circle. */
const SAME = 4
/** Overlap along one circle longer than this is a doubled line. */
const DOUBLED = 10
/** A crossing shallower than this reads as two lines merging: counted as doubled. */
const SHALLOW = (15 * Math.PI) / 180
/** Link ends at a variable closer than this (about 15°) crowd its arrowheads. */
const TIGHT = 0.26
/** Link ends this close, both arrows or both tails, read as one merged end. */
export const MERGE = 0.02
const SHORT = 120
const LONG = 420
/** A label slot: a box beside the dot, in one of eight directions. */
/** A typical label, for variables whose label size isn't known. */
const SLOT = { w: 110, h: 34 }
/** How far a label may sit from its dot, as the label placer tries. */
const LABEL_GAPS = [6, 16, 28]
/** Clearance a loop marker needs round it. */
const MARKER = 26
/** How far outside its loop a marker may sit and still read as the loop's. */
const BESIDE = MARKER + 30
/** A link reaching this far past every variable sticks out of the drawing. */
export const REACH = 90
/**
 * A loop drawn this many times longer than the shortest way round its variables (their convex
 * hull) is bigger than it needs to be. A ring of variables is about 1.1.
 */
const OVERSIZE = 1.7
/** Two links closer than this, away from any dot, read as one thick line or a tangle. */
const NEAR = 15
/** Near a dot links meet anyway: only closeness farther out counts. */
const CLEAR_OF_ENDS = 30
/** Running that close for longer than this reads as two lines pressed together. */
const RUN = 30

function angleOf({ p, c }: { p: Point; c: Point }): number {
  return Math.atan2(p.y - c.y, p.x - c.x)
}

/** Whether angle `a` (about the curve's center) lies on the curve's arc. */
function onArc({ curve, a }: { curve: Curve; a: number }): boolean {
  const dir = Math.sign(curve.sweep) || 1
  const rel = (((a - curve.start) * dir) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2)
  return rel <= Math.abs(curve.sweep) + 1e-9
}

/** Where along a straight curve `p` projects, 0 to 1. */
function along({ curve, p }: { curve: Curve; p: Point }): number {
  const dx = curve.p1.x - curve.p0.x
  const dy = curve.p1.y - curve.p0.y
  return ((p.x - curve.p0.x) * dx + (p.y - curve.p0.y) * dy) / (dx * dx + dy * dy || 1)
}

function onCurve({ curve, p }: { curve: Curve; p: Point }): boolean {
  if (curve.center) return onArc({ curve, a: angleOf({ p, c: curve.center }) })
  const t = along({ curve, p })
  return t >= -1e-9 && t <= 1 + 1e-9
}

function circleCircle(a: { c: Point; r: number }, b: { c: Point; r: number }): Point[] {
  const d = Math.hypot(b.c.x - a.c.x, b.c.y - a.c.y)
  if (d < 1e-9 || d > a.r + b.r || d < Math.abs(a.r - b.r)) return []
  const x = (d * d + a.r * a.r - b.r * b.r) / (2 * d)
  const h = Math.sqrt(Math.max(0, a.r * a.r - x * x))
  const ux = (b.c.x - a.c.x) / d
  const uy = (b.c.y - a.c.y) / d
  const m = { x: a.c.x + ux * x, y: a.c.y + uy * x }
  return [
    { x: m.x - uy * h, y: m.y + ux * h },
    { x: m.x + uy * h, y: m.y - ux * h },
  ]
}

function lineCircle({ p0, p1 }: { p0: Point; p1: Point }, { c, r }: { c: Point; r: number }): Point[] {
  const dx = p1.x - p0.x
  const dy = p1.y - p0.y
  const fx = p0.x - c.x
  const fy = p0.y - c.y
  const a = dx * dx + dy * dy
  const b = 2 * (fx * dx + fy * dy)
  const disc = b * b - 4 * a * (fx * fx + fy * fy - r * r)
  if (a < 1e-12 || disc < 0) return []
  const s = Math.sqrt(disc)
  return [(-b - s) / (2 * a), (-b + s) / (2 * a)].map((t) => ({ x: p0.x + dx * t, y: p0.y + dy * t }))
}

function lineLine(a: Curve, b: Curve): Point[] {
  const d1 = { x: a.p1.x - a.p0.x, y: a.p1.y - a.p0.y }
  const d2 = { x: b.p1.x - b.p0.x, y: b.p1.y - b.p0.y }
  const den = d1.x * d2.y - d1.y * d2.x
  if (Math.abs(den) < 1e-9) return []
  const t = ((b.p0.x - a.p0.x) * d2.y - (b.p0.y - a.p0.y) * d2.x) / den
  return [{ x: a.p0.x + d1.x * t, y: a.p0.y + d1.y * t }]
}

// A box round each curve, kept per curve object (curves never change once made): a circle's
// whole box for an arc, the box of its pieces' ends for a Bézier. Nothing outside it is on it.
type Bounds = { x0: number; y0: number; x1: number; y1: number }
const boundsOf = new WeakMap<Curve, Bounds>()
function bounds(curve: Curve): Bounds {
  let b = boundsOf.get(curve)
  if (b) return b
  if (curve.center) {
    const { x, y } = curve.center
    b = { x0: x - curve.r, y0: y - curve.r, x1: x + curve.r, y1: y + curve.r }
  } else {
    const ps = curve.ctrl ? [curve.p0, ...curvePieces(curve).map((piece) => piece.p1)] : [curve.p0, curve.p1]
    const xs = ps.map((q) => q.x)
    const ys = ps.map((q) => q.y)
    b = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
  }
  boundsOf.set(curve, b)
  return b
}

/** Whether `p` is at least `d` (plus a hair, for rounding) from the curve's box, so from the curve. */
function farFrom({ curve, p, d }: { curve: Curve; p: Point; d: number }): boolean {
  const b = bounds(curve)
  const dx = Math.max(b.x0 - p.x, 0, p.x - b.x1)
  const dy = Math.max(b.y0 - p.y, 0, p.y - b.y1)
  return dx * dx + dy * dy > (d + 1) * (d + 1)
}

/** Whether two curves' boxes (grown a pixel, for rounding) are apart, so the curves can't meet. */
function apart(a: Curve, b: Curve): boolean {
  const [p, q] = [bounds(a), bounds(b)]
  return p.x1 + 1 < q.x0 || q.x1 + 1 < p.x0 || p.y1 + 1 < q.y0 || q.y1 + 1 < p.y0
}

/** Where two curves meet, exactly. Curves on one circle or line are left to `doubledLength`. */
export function intersections(a: Curve, b: Curve): Point[] {
  // A Bézier meets things where one of its short straight pieces does; a crossing right at a
  // joint between pieces is found by both, so keep one.
  if (apart(a, b)) return []
  if (a.ctrl || b.ctrl) {
    const found = curvePieces(a).flatMap((pa) => curvePieces(b).flatMap((pb) => intersections(pa, pb)))
    return found.filter((p, i) => found.findIndex((q) => Math.hypot(p.x - q.x, p.y - q.y) < 1) === i)
  }
  let points: Point[]
  if (a.center && b.center) points = circleCircle({ c: a.center, r: a.r }, { c: b.center, r: b.r })
  else if (a.center) points = lineCircle(b, { c: a.center, r: a.r })
  else if (b.center) points = lineCircle(a, { c: b.center, r: b.r })
  else points = lineLine(a, b)
  return points.filter((p) => onCurve({ curve: a, p }) && onCurve({ curve: b, p }))
}

/** Heading of a curve where it passes `p`. */
function headingAt({ curve, p }: { curve: Curve; p: Point }): number {
  if (curve.ctrl) {
    const pieces = curvePieces(curve)
    const d = pieces.map((piece) => distanceTo({ curve: piece, p }))
    return headingAt({ curve: pieces[d.indexOf(Math.min(...d))], p })
  }
  if (!curve.center) return curveHeading({ curve, t: 0 })
  return angleOf({ p, c: curve.center }) + (Math.sign(curve.sweep) * Math.PI) / 2
}

/** Distance from `p` to the nearest point of a curve. */
export function distanceTo({ curve, p }: { curve: Curve; p: Point }): number {
  if (curve.ctrl) return Math.min(...curvePieces(curve).map((piece) => distanceTo({ curve: piece, p })))
  const ends = Math.min(Math.hypot(p.x - curve.p0.x, p.y - curve.p0.y), Math.hypot(p.x - curve.p1.x, p.y - curve.p1.y))
  if (curve.center) {
    const a = angleOf({ p, c: curve.center })
    return onArc({ curve, a }) ? Math.abs(Math.hypot(p.x - curve.center.x, p.y - curve.center.y) - curve.r) : ends
  }
  const t = Math.max(0, Math.min(1, along({ curve, p })))
  return Math.hypot(p.x - (curve.p0.x + (curve.p1.x - curve.p0.x) * t), p.y - (curve.p0.y + (curve.p1.y - curve.p0.y) * t))
}

/** How long two curves run along one circle (or line) together. */
function doubledLength(a: Curve, b: Curve): number {
  // With a Bézier: how much of `b` runs within SAME of `a`, away from the dots at its ends,
  // where links sharing a variable meet anyway.
  if (a.ctrl || b.ctrl) {
    const samples = curveSamples({ curve: b, t0: 0, t1: 1, spacing: 4 })
    const away = (p: Point) => [b.p0, b.p1].every((e) => Math.hypot(p.x - e.x, p.y - e.y) > 2 * AT_END)
    return (samples.filter((p) => away(p) && !farFrom({ curve: a, p, d: SAME }) && distanceTo({ curve: a, p }) < SAME).length / samples.length) * b.length
  }
  if (a.center && b.center) {
    if (Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y) > SAME || Math.abs(a.r - b.r) > SAME) return 0
    const samples = curveSamples({ curve: b, t0: 0, t1: 1, spacing: 4 })
    const shared = samples.filter((p) => onArc({ curve: a, a: angleOf({ p, c: a.center ?? p }) })).length
    return (shared / samples.length) * b.length
  }
  if (a.center || b.center) return 0
  if ([b.p0, b.p1].some((p) => lineDistance(a, p) > SAME)) return 0
  const ts = [along({ curve: a, p: b.p0 }), along({ curve: a, p: b.p1 })].sort((x, y) => x - y)
  return Math.max(0, Math.min(1, ts[1]) - Math.max(0, ts[0])) * a.length
}

function lineDistance(line: Curve, p: Point): number {
  const dx = line.p1.x - line.p0.x
  const dy = line.p1.y - line.p0.y
  return Math.abs((p.x - line.p0.x) * dy - (p.y - line.p0.y) * dx) / (Math.hypot(dx, dy) || 1)
}

function inside({ p, polygon }: { p: Point; polygon: Point[] }): boolean {
  let hit = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]
    const b = polygon[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit
  }
  return hit
}

function area(polygon: Point[]): number {
  return Math.abs(polygon.reduce((sum, p, i) => {
    const q = polygon[(i + 1) % polygon.length]
    return sum + p.x * q.y - q.x * p.y
  }, 0)) / 2
}

function perimeter(polygon: Point[]): number {
  return polygon.reduce((sum, p, i) => {
    const q = polygon[(i + 1) % polygon.length]
    return sum + Math.hypot(q.x - p.x, q.y - p.y)
  }, 0)
}

/** A loop's outline, from the links between its members in order; null when one is missing. */
function outline({ loop, linkOf }: { loop: string[]; linkOf: LinkOf }): Point[] | null {
  const points: Point[] = []
  for (let i = 0; i < loop.length; i++) {
    const link = linkOf(loop[i], loop[(i + 1) % loop.length])
    if (!link) return null
    points.push(...curveSamples({ curve: link.curve, t0: 0, t1: 1, spacing: 8 }).slice(0, -1))
  }
  return points
}

/** The first link from one variable to another. */
type LinkOf = (from: string, to: string) => ScoreLink | undefined

function linksBetween(links: ScoreLink[]): LinkOf {
  const byEnds = new Map<string, ScoreLink>()
  for (const l of links) if (!byEnds.has(`${l.from}\n${l.to}`)) byEnds.set(`${l.from}\n${l.to}`, l)
  return (from, to) => byEnds.get(`${from}\n${to}`)
}

/** The convex hull of points, clockwise on screen. */
function hull(points: Point[]): Point[] {
  const ps = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
  if (ps.length < 3) return ps
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
  const half = (list: Point[]) => {
    const out: Point[] = []
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop()
      out.push(p)
    }
    return out.slice(0, -1)
  }
  return [...half(ps), ...half([...ps].reverse())]
}

/**
 * How far each link reaches outside the convex hull of the variables. A link bows a little to
 * go round; one reaching far past every variable makes the drawing sprawl.
 */
export function reachPast({ nodes, samples }: { nodes: Point[]; samples: Point[][] }): number[] {
  const h = hull(nodes)
  if (h.length < 3) return samples.map(() => 0)
  const sides = h.map((a, i) => {
    const b = h[(i + 1) % h.length]
    return { a, dx: b.x - a.x, dy: b.y - a.y, len: Math.hypot(b.x - a.x, b.y - a.y) || 1 }
  })
  // Past the hull: the farthest past any side's line (all are ≤ 0 inside).
  const outside = (p: Point) => Math.max(0, ...sides.map((s) => -(s.dx * (p.y - s.a.y) - s.dy * (p.x - s.a.x)) / s.len))
  return samples.map((ps) => Math.max(0, ...ps.map(outside)))
}

/** Rounds a positive quantity to 5% steps, so tiny differences don't decide anything. */
function steps(value: number): number {
  return value > 0 ? Math.round(Math.log(value) / Math.log(1.05)) : 0
}

export function scoreDrawing({
  nodes,
  links,
  loops,
  firstOnly = false,
  pending = [],
  sprawl = true,
}: {
  nodes: ScoreNode[]
  links: ScoreLink[]
  loops: string[][]
  /** Measure tier 1 only, leaving later tiers at 0: enough to rule a drawing out early. */
  firstOnly?: boolean
  /** Links still to draw between variables already placed (while laying out): shorter is better. */
  pending?: { from: string; to: string }[]
  /** Count links reaching far past the variables (off for a search that may sprawl first). */
  sprawl?: boolean
}): Score {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const linkOf = linksBetween(links)
  let through = 0
  for (const link of links)
    for (const node of nodes)
      if (node.id !== link.from && node.id !== link.to &&
        !farFrom({ curve: link.curve, p: node, d: node.r + THROUGH }) &&
        distanceTo({ curve: link.curve, p: node }) < node.r + THROUGH
      )
        through++
  let doubled = 0
  let crossings = 0
  links.forEach((a, i) => {
    for (let k = i + 1; k < links.length; k++) {
      const b = links[k]
      if (doubledLength(a.curve, b.curve) > DOUBLED) {
        doubled++
        continue
      }
      if (a.petal && a.petal === b.petal) continue
      // Only where the two links meet: a crossing beside some other link's end is still a crossing.
      const ends = [a.from, a.to].filter((id) => id === b.from || id === b.to).flatMap((id) => byId.get(id) ?? [])
      for (const p of intersections(a.curve, b.curve)) {
        if (ends.some((n) => Math.hypot(p.x - n.x, p.y - n.y) < n.r + AT_END)) continue
        const turn = Math.abs(wrapAngle(headingAt({ curve: a.curve, p }) - headingAt({ curve: b.curve, p })))
        if (Math.min(turn, Math.PI - turn) < SHALLOW) doubled++
        else crossings++
      }
    }
  })
  const outlines = loops.map((loop) => ({ loop, shape: outline({ loop, linkOf }) }))
  // Two loops through one variable cross there when their ways in and out alternate round it.
  const rays = (loop: string[], id: string): [number, number] | null => {
    const i = loop.indexOf(id)
    if (i < 0) return null
    const into = linkOf(loop[(i - 1 + loop.length) % loop.length], id)
    const out = linkOf(id, loop[(i + 1) % loop.length])
    if (!into || !out) return null
    return [curveHeading({ curve: into.curve, t: 1 }) + Math.PI, curveHeading({ curve: out.curve, t: 0 })]
  }
  const turn = (a: number) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
  const petalAt = (loop: string[], id: string) =>
    loop.every((from, i) => linkOf(from, loop[(i + 1) % loop.length])?.petal === id)
  for (const node of nodes)
    loops.forEach((a, i) => {
      const ra = rays(a, node.id)
      if (ra)
        for (const b of loops.slice(i + 1)) {
          const rb = rays(b, node.id)
          if (!rb || (petalAt(a, node.id) && petalAt(b, node.id))) continue
          const near = ra.some((x) => rb.some((y) => Math.abs(wrapAngle(x - y)) < 0.05))
          const between = (x: number) => turn(x - ra[0]) < turn(ra[1] - ra[0])
          if (!near && between(rb[0]) !== between(rb[1])) crossings++
        }
    })
  // A variable inside a loop it isn't on, unless one of its own loops, finished earlier, lies
  // wholly within that one (inside it or on it): a later loop going round an earlier one reads
  // fine; a variable put inside an earlier loop cuts through it. `loops` come in the order they
  // were finished.
  const within = (inner: string[], shape: Point[], outer: string[]) =>
    inner.every((id) => {
      const n = byId.get(id)
      return outer.includes(id) || (n !== undefined && inside({ p: n, polygon: shape }))
    })
  const hops = (l: string[]) => l.map((id, i) => `${id}>${l[(i + 1) % l.length]}`)
  const shareLink = (a: string[], b: string[]) => hops(a).some((hop) => hops(b).includes(hop))
  let enclosed = 0
  for (const { loop, shape } of outlines)
    if (shape)
      for (const node of nodes)
        if (
          !loop.includes(node.id) &&
          inside({ p: node, polygon: shape }) &&
          // Fine inside a loop drawn earlier, or one it shares a link with: that splits the loop.
          !loops.some(
            (own, i) =>
              (i < loops.indexOf(loop) || shareLink(own, loop)) && own.includes(node.id) && within(own, shape, loop),
          )
        )
          enclosed++
  if (firstOnly) {
    const zero = { unlabelled: 0, noMarker: 0, tight: 0, lengths: 0, close: 0, far: 0, oversize: 0, inward: 0, stretch: 0, spread: 0, unround: 0 }
    return { tiers: [[through, doubled, crossings, enclosed], [0, 0, 0, 0, 0], [0], [0], [0, 0]], measures: { through, doubled, crossings, enclosed, ...zero } }
  }
  const SPACING = 6
  const sampledLinks = links.map((l) => curveSamples({ curve: l.curve, t0: 0, t1: 1, spacing: SPACING }))
  const all = sampledLinks.flat()
  // Link samples bucketed by MARKER-sized cells, so a box or spot only checks the cells round it.
  const cells = new Map<number, Point[]>()
  const cellOf = (v: number) => Math.floor(v / MARKER)
  // Both cell coordinates packed into one number: cells stay within ±2^20.
  const key = (i: number, j: number) => i * 2097152 + j
  for (const q of all) {
    const k = key(cellOf(q.x), cellOf(q.y))
    cells.get(k)?.push(q) ?? cells.set(k, [q])
  }
  // Which link each sample is on, and the samples by each link's arrowhead.
  const lineOf = new Map<Point, number>()
  sampledLinks.forEach((ps, i) => ps.forEach((p) => lineOf.set(p, i)))
  const tips = new Set(
    links.flatMap((l, i) => {
      const to = byId.get(l.to)
      return to ? sampledLinks[i].filter((p) => Math.hypot(p.x - to.x, p.y - to.y) < to.r + 16) : []
    }),
  )
  // A label is drawn on a halo, so it may lie across one link; not across two, an arrowhead or a dot.
  const blocked = (box: { x: number; y: number; w: number; h: number }, self: ScoreNode) => {
    const under = new Set<number>()
    for (let i = cellOf(box.x); i <= cellOf(box.x + box.w); i++)
      for (let j = cellOf(box.y); j <= cellOf(box.y + box.h); j++)
        for (const p of cells.get(key(i, j)) ?? [])
          if (p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h) {
            if (tips.has(p)) return true
            under.add(lineOf.get(p) ?? -1)
            if (under.size > 1) return true
          }
    return nodes.some(
      (n) => n !== self && n.x + n.r > box.x && n.x - n.r < box.x + box.w && n.y + n.r > box.y && n.y - n.r < box.y + box.h,
    )
  }
  let unlabelled = 0
  for (const node of nodes) {
    const { w, h } = node.label ?? SLOT
    // Beside the dot, as the label placer puts it: its nearest edge `gap` off the dot.
    const free = LABEL_GAPS.some((gap) =>
      Array.from({ length: 16 }, (_, i) => (i * Math.PI) / 8).some((a) => {
        const [ux, uy] = [Math.cos(a), Math.sin(a)]
        const d = node.r + gap + Math.min(w / 2 / Math.abs(ux || 1e-9), h / 2 / Math.abs(uy || 1e-9))
        return !blocked({ x: node.x + ux * d - w / 2, y: node.y + uy * d - h / 2, w, h }, node)
      }),
    )
    if (!free) unlabelled++
  }
  // Pairs of links running side by side: samples of one within NEAR of the other, away from
  // every end, for longer than RUN. Doubled lines are counted in tier 1; one clover's petals
  // meet at their hub by design.
  const ends = links.map((l) => [l.curve.p0, l.curve.p1])
  const clearOfEnds = (p: Point, i: number) => ends[i].every((e) => Math.hypot(p.x - e.x, p.y - e.y) > CLEAR_OF_ENDS)
  const runs = new Map<number, number>()
  sampledLinks.forEach((ps, i) => {
    for (const p of ps) {
      if (!clearOfEnds(p, i)) continue
      const seen = new Set<number>()
      for (let x = cellOf(p.x) - 1; x <= cellOf(p.x) + 1; x++)
        for (let y = cellOf(p.y) - 1; y <= cellOf(p.y) + 1; y++)
          for (const q of cells.get(key(x, y)) ?? []) {
            const k = lineOf.get(q) ?? i
            if (k > i && !seen.has(k) && Math.hypot(q.x - p.x, q.y - p.y) < NEAR && clearOfEnds(p, k)) seen.add(k)
          }
      for (const k of seen) runs.set(i * links.length + k, (runs.get(i * links.length + k) ?? 0) + SPACING)
    }
  })
  const far = reachPast({ nodes, samples: sampledLinks }).reduce((sum, d) => sum + Math.floor(d / REACH), 0)
  // Loops much bigger than the way round their variables needs. Not two-variable loops: holding
  // those in flattens them into slivers whose two links nearly touch.
  const oversize = outlines.filter(({ loop, shape }) => {
    if (!shape || loop.length < 3) return false
    const h = hull(loop.flatMap((id) => byId.get(id) ?? []))
    return h.length >= 3 && perimeter(shape) > OVERSIZE * perimeter(h)
  }).length
  let close = 0
  for (const [pair, run] of runs) {
    const [a, b] = [links[Math.floor(pair / links.length)], links[pair % links.length]]
    if (run > RUN && !(a.petal && a.petal === b.petal) && doubledLength(a.curve, b.curve) <= DOUBLED) close++
  }
  const clearOf = (p: Point) => {
    for (let i = cellOf(p.x) - 1; i <= cellOf(p.x) + 1; i++)
      for (let j = cellOf(p.y) - 1; j <= cellOf(p.y) + 1; j++)
        for (const q of cells.get(key(i, j)) ?? []) if (Math.hypot(q.x - p.x, q.y - p.y) < MARKER) return false
    return true
  }
  let noMarker = 0
  for (const { shape } of outlines) {
    if (!shape) continue
    const xs = shape.map((p) => p.x)
    const ys = shape.map((p) => p.y)
    let room = false
    // Row by row, where the outline's edges cross the row: a point is inside when an odd number
    // of them lie to its right (the same sum `inside` does, once per row instead of per point).
    // A marker may also sit just outside its loop, within BESIDE of the outline.
    const [x0, x1, y0, y1] = [Math.min(...xs) - BESIDE, Math.max(...xs) + BESIDE, Math.min(...ys) - BESIDE, Math.max(...ys) + BESIDE]
    const rows: number[][] = []
    for (let y = y0; y <= y1; y += 8) rows.push(rowCrossings({ polygon: shape, y }))
    const beside = (p: Point) => shape.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < BESIDE)
    for (let x = x0; x <= x1 && !room; x += 8)
      for (let y = y0, r = 0; y <= y1 && !room; y += 8, r++) {
        const p = { x, y }
        room =
          clearOf(p) &&
          nodes.every((n) => Math.hypot(n.x - x, n.y - y) >= MARKER + n.r) &&
          (insideRow({ xs: rows[r], x }) || beside(p))
      }
    if (!room) noMarker++
  }
  let tight = 0
  for (const node of nodes) {
    const rays = links.flatMap((l) => [
      ...(l.from === node.id ? [{ a: curveHeading({ curve: l.curve, t: 0 }), out: true }] : []),
      ...(l.to === node.id ? [{ a: curveHeading({ curve: l.curve, t: 1 }) + Math.PI, out: false }] : []),
    ])
    const sorted = rays
      .map((r) => ({ ...r, a: ((r.a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) }))
      .sort((x, y) => x.a - y.a)
    sorted.forEach((r, i) => {
      const next = i + 1 < sorted.length ? sorted[i + 1] : { ...sorted[0], a: sorted[0].a + Math.PI * 2 }
      const gap = next.a - r.a
      // Arrows (or tails) arriving along one line merge into one; only near misses crowd.
      if (sorted.length > 1 && gap < TIGHT && !(gap < MERGE && r.out === next.out)) tight++
    })
  }
  const lengths = links.filter((l) => {
    const d = Math.hypot(l.curve.p1.x - l.curve.p0.x, l.curve.p1.y - l.curve.p0.y)
    return d < SHORT || d > LONG
  }).length
  // Free links cutting through a loop they aren't on crowd it; they should go round instead.
  const onLoop = (l: ScoreLink, loop: string[]) =>
    loop.some((id, i) => id === l.from && loop[(i + 1) % loop.length] === l.to)
  const inward = links.filter((l) => {
    if (!l.free) return false
    const mid = curvePoint({ curve: l.curve, t: 0.5 })
    return outlines.some(({ loop, shape }) => shape && !onLoop(l, loop) && inside({ p: mid, polygon: shape }))
  }).length
  const points = [...all, ...nodes]
  const w = Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x))
  const h = Math.max(...points.map((p) => p.y)) - Math.min(...points.map((p) => p.y))
  const shapes = outlines.flatMap((o) => (o.shape && o.shape.length > 2 ? [o.shape] : []))
  const roundness = shapes.length
    ? shapes.reduce((sum, s) => sum + (4 * Math.PI * area(s)) / perimeter(s) ** 2, 0) / shapes.length
    : 1
  const measures = {
    through,
    doubled,
    crossings,
    enclosed,
    unlabelled,
    noMarker,
    tight,
    lengths,
    close,
    far,
    oversize,
    inward,
    stretch: steps(
      pending.reduce((sum, l) => {
        const [a, b] = [byId.get(l.from), byId.get(l.to)]
        return a && b ? sum + Math.hypot(a.x - b.x, a.y - b.y) : sum
      }, 0),
    ),
    spread: steps((w * h) / Math.max(1, nodes.length)),
    unround: Math.round((1 - roundness) / 0.05),
  }
  return {
    tiers: [
      [measures.through, measures.doubled, measures.crossings, measures.enclosed],
      [measures.unlabelled, measures.noMarker, measures.tight, measures.lengths, measures.close, sprawl ? measures.far : 0, sprawl ? measures.oversize : 0],
      // Its own tier: going round only decides once labels, markers and link ends are settled.
      [measures.inward],
      // Its own tier, before compactness: variables still to be linked should sit near each other.
      [measures.stretch],
      [measures.spread, measures.unround],
    ],
    measures,
  }
}

/** Negative when `a` is the better drawing: tier by tier, each tier's total first, then in order. */
export function compareScores(a: Score, b: Score): number {
  for (let tier = 0; tier < a.tiers.length; tier++) {
    const sum = (s: Score) => s.tiers[tier].reduce((x, y) => x + y, 0)
    if (sum(a) !== sum(b)) return sum(a) - sum(b)
    for (let i = 0; i < a.tiers[tier].length; i++)
      if (a.tiers[tier][i] !== b.tiers[tier][i]) return a.tiers[tier][i] - b.tiers[tier][i]
  }
  return 0
}

/** One line: the three tiers, measures joined by dots. */
export function formatScore(score: Score): string {
  return score.tiers.map((t) => t.join('·')).join(' | ')
}
