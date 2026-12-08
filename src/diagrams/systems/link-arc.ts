import type { Point } from '../../core/geometry.ts'
import { n } from '../../core/svg.ts'
import { wrapAngle } from './vec.ts'

/**
 * Links drawn as single circle arcs. An arc meets its chord at the same angle at both ends, so a
 * link asked for two different end headings takes the arc that splits the difference; where both
 * headings come from one circle, the arc lies on it. Positions along a curve are given as t, the
 * fraction of its length.
 */

/** A circle arc, a cubic Bézier when `ctrl` is set, or else a straight line when `center` is null. */
export interface Curve {
  p0: Point
  p1: Point
  center: Point | null
  r: number
  /** Angle of `p0` about the center. */
  start: number
  /** Signed turn about the center: positive runs clockwise on screen. */
  sweep: number
  length: number
  /** A Bézier chain's control points, two per cubic (its `center` is null). */
  ctrl?: [Point, Point][]
  /** Where its cubics meet, first p0 and last p1. */
  knots?: Point[]
  /** Its length so far at even steps of its parameter, for t by length. */
  table?: number[]
}

/** Table steps per cubic. */
const BEZIER_STEPS = 48

/** Which cubic of a chain parameter `u` (0 to 1 over the whole chain) falls in, and where in it. */
function bezierLocal(curve: Curve, u: number): { i: number; l: number } {
  const n = (curve.ctrl as [Point, Point][]).length
  const i = Math.min(n - 1, Math.max(0, Math.floor(u * n)))
  return { i, l: u * n - i }
}

function cubicAt(curve: Curve, i: number, l: number): Point {
  const [a, b] = (curve.ctrl as [Point, Point][])[i]
  const [p0, p1] = [(curve.knots as Point[])[i], (curve.knots as Point[])[i + 1]]
  const v = 1 - l
  const [w0, w1, w2, w3] = [v * v * v, 3 * v * v * l, 3 * v * l * l, l * l * l]
  return { x: w0 * p0.x + w1 * a.x + w2 * b.x + w3 * p1.x, y: w0 * p0.y + w1 * a.y + w2 * b.y + w3 * p1.y }
}

/** A cubic's derivative in its own parameter. */
function cubicSlope(curve: Curve, i: number, l: number): Point {
  const [a, b] = (curve.ctrl as [Point, Point][])[i]
  const [p0, p1] = [(curve.knots as Point[])[i], (curve.knots as Point[])[i + 1]]
  const v = 1 - l
  return {
    x: 3 * v * v * (a.x - p0.x) + 6 * v * l * (b.x - a.x) + 3 * l * l * (p1.x - b.x),
    y: 3 * v * v * (a.y - p0.y) + 6 * v * l * (b.y - a.y) + 3 * l * l * (p1.y - b.y),
  }
}

function bezierAt(curve: Curve, u: number): Point {
  const { i, l } = bezierLocal(curve, u)
  return cubicAt(curve, i, l)
}

/** The chain parameter at `t`, a fraction of its length. */
function bezierParam(curve: Curve, t: number): number {
  const table = curve.table as number[]
  const steps = table.length - 1
  const want = Math.max(0, Math.min(1, t)) * curve.length
  let i = 1
  while (i < steps && table[i] < want) i++
  const span = table[i] - table[i - 1] || 1
  return (i - 1 + (want - table[i - 1]) / span) / steps
}

/**
 * A cubic Bézier from `from` to `to`, leaving along heading `start` and arriving along `end`
 * (radians), each control point `reach` times the chord out from its end.
 */
export function bezierCurve({
  from,
  to,
  start,
  end,
  reach = 0.4,
  reachEnd = reach,
}: {
  from: Point
  to: Point
  start: number
  end: number
  reach?: number
  /** The `to` end's reach, when it differs. */
  reachEnd?: number
}): Curve {
  const chord = Math.hypot(to.x - from.x, to.y - from.y)
  const [k0, k1] = [chord * reach, chord * reachEnd]
  return bezierThrough({
    from,
    to,
    ctrl: [
      { x: from.x + Math.cos(start) * k0, y: from.y + Math.sin(start) * k0 },
      { x: to.x - Math.cos(end) * k1, y: to.y - Math.sin(end) * k1 },
    ],
  })
}

/** The cubic Bézier from `from` to `to` with control points `ctrl`. */
export function bezierThrough({ from, to, ctrl }: { from: Point; to: Point; ctrl: [Point, Point] }): Curve {
  return bezierChain({ knots: [from, to], ctrl: [ctrl] })
}

/**
 * A chain of cubic Béziers through `knots`, two control points per cubic: one curve whose
 * bending can change gradually along it, as no single cubic's can.
 */
export function bezierChain({ knots, ctrl }: { knots: Point[]; ctrl: [Point, Point][] }): Curve {
  const curve: Curve = { p0: knots[0], p1: knots[knots.length - 1], center: null, r: 0, start: 0, sweep: 0, length: 0, ctrl, knots }
  const steps = BEZIER_STEPS * ctrl.length
  const table = [0]
  let last = curve.p0
  for (let i = 1; i <= steps; i++) {
    const p = bezierAt(curve, i / steps)
    table.push(table[i - 1] + Math.hypot(p.x - last.x, p.y - last.y))
    last = p
  }
  return { ...curve, table, length: table[steps] }
}

/** A Bézier as `count` straight pieces, for exact line maths (the score); other curves as is. */
// Curves are never changed once made, and the score asks for the same curve's pieces and
// samples thousands of times, so both are kept per curve object. Callers only read them.
const piecesOf = new WeakMap<Curve, Curve[]>()
const samplesOf = new WeakMap<Curve, Map<number, Point[]>>()

export function curvePieces(curve: Curve, count = 16): Curve[] {
  if (!curve.ctrl) return [curve]
  if (count !== 16) return cutPieces(curve, count)
  let pieces = piecesOf.get(curve)
  if (!pieces) piecesOf.set(curve, (pieces = cutPieces(curve, count)))
  return pieces
}

function cutPieces(curve: Curve, count: number): Curve[] {
  const points = Array.from({ length: count + 1 }, (_, i) => curvePoint({ curve, t: i / count }))
  return points.slice(1).map((p1, i) => {
    const p0 = points[i]
    return { p0, p1, center: null, r: 0, start: 0, sweep: 0, length: Math.hypot(p1.x - p0.x, p1.y - p0.y) }
  })
}

/** The most a curve's heading at either end may turn from its chord: a little past square. */
const MAX_TURN = 1.62

/**
 * The arc from `from` to `to` whose turn from the chord is the mean of what `start` and `end`
 * ask for (radians), held within MAX_TURN.
 */
export function curveBetween({
  from,
  to,
  start,
  end,
  stretch = 1,
}: {
  from: Point
  to: Point
  start: number
  end: number
  /** Scales the turn from the chord, so the arc bulges further than its circle would. */
  stretch?: number
}): Curve {
  const chord = Math.hypot(to.x - from.x, to.y - from.y)
  const angle = Math.atan2(to.y - from.y, to.x - from.x)
  const asked = (wrapAngle(start - angle) - wrapAngle(end - angle)) / 2
  const turn = Math.max(-MAX_TURN, Math.min(MAX_TURN, asked)) * stretch
  if (Math.abs(turn) < 1e-4 || chord < 1e-6)
    return { p0: from, p1: to, center: null, r: 0, start: 0, sweep: 0, length: chord }
  const r = chord / (2 * Math.abs(Math.sin(turn)))
  const heading = angle + turn
  const side = Math.sign(turn)
  const center = {
    x: from.x + Math.sin(heading) * r * side,
    y: from.y - Math.cos(heading) * r * side,
  }
  const sweep = -2 * turn
  return {
    p0: from,
    p1: to,
    center,
    r,
    start: Math.atan2(from.y - center.y, from.x - center.x),
    sweep,
    length: r * Math.abs(sweep),
  }
}

export function curvePoint({ curve, t }: { curve: Curve; t: number }): Point {
  const { p0, p1, center, r, start, sweep } = curve
  if (curve.ctrl) return bezierAt(curve, bezierParam(curve, t))
  if (!center) return { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t }
  const angle = start + sweep * t
  return { x: center.x + Math.cos(angle) * r, y: center.y + Math.sin(angle) * r }
}

/** Direction of travel at t, in radians. */
export function curveHeading({ curve, t }: { curve: Curve; t: number }): number {
  const { p0, p1, center, start, sweep } = curve
  if (curve.ctrl) {
    const { i, l } = bezierLocal(curve, bezierParam(curve, t))
    const d = cubicSlope(curve, i, l)
    return Math.atan2(d.y, d.x)
  }
  if (!center) return Math.atan2(p1.y - p0.y, p1.x - p0.x)
  return start + sweep * t + (Math.sign(sweep) * Math.PI) / 2
}

/** SVG path data for the curve between two positions. */
export function curvePath({ curve, t0, t1 }: { curve: Curve; t0: number; t1: number }): string {
  const a = curvePoint({ curve, t: t0 })
  const b = curvePoint({ curve, t: t1 })
  const move = `M${n(a.x)} ${n(a.y)}`
  if (curve.ctrl) {
    // Each cubic's part between the two parameters: its control points lie along the part's
    // end tangents, a third of its parameter span times the derivative out.
    const count = curve.ctrl.length
    const [u0, u1] = [bezierParam(curve, t0), bezierParam(curve, t1)]
    let path = move
    for (let i = Math.min(count - 1, Math.floor(u0 * count)); i < count && i / count < u1; i++) {
      const [l0, l1] = [Math.max(0, u0 * count - i), Math.min(1, u1 * count - i)]
      if (l1 <= l0) continue
      const [pa, pb] = [cubicAt(curve, i, l0), cubicAt(curve, i, l1)]
      const [da, db] = [cubicSlope(curve, i, l0), cubicSlope(curve, i, l1)]
      const h = (l1 - l0) / 3
      path += `C${n(pa.x + da.x * h)} ${n(pa.y + da.y * h)} ${n(pb.x - db.x * h)} ${n(pb.y - db.y * h)} ${n(pb.x)} ${n(pb.y)}`
    }
    return path
  }
  if (!curve.center) return `${move}L${n(b.x)} ${n(b.y)}`
  const sweep = curve.sweep * (t1 - t0)
  const large = Math.abs(sweep) > Math.PI ? 1 : 0
  const clockwise = sweep > 0 ? 1 : 0
  return `${move}A${n(curve.r)} ${n(curve.r)} 0 ${large} ${clockwise} ${n(b.x)} ${n(b.y)}`
}

export function curveLength(curve: Curve): number {
  return curve.length
}

/** The step in t that covers `distance` along the curve. */
export function curveStep({ curve, distance }: { curve: Curve; distance: number }): number {
  return distance / Math.max(1e-6, curve.length)
}

/** Points along the curve between two positions, for collision checks. */
export function curveSamples({
  curve,
  t0,
  t1,
  spacing = 6,
}: {
  curve: Curve
  t0: number
  t1: number
  spacing?: number
}): Point[] {
  if (t0 !== 0 || t1 !== 1) return sample({ curve, t0, t1, spacing })
  let bySpacing = samplesOf.get(curve)
  if (!bySpacing) samplesOf.set(curve, (bySpacing = new Map()))
  let points = bySpacing.get(spacing)
  if (!points) bySpacing.set(spacing, (points = sample({ curve, t0, t1, spacing })))
  return points
}

function sample({ curve, t0, t1, spacing }: { curve: Curve; t0: number; t1: number; spacing: number }): Point[] {
  const count = Math.max(2, Math.ceil((curve.length * Math.abs(t1 - t0)) / spacing))
  return Array.from({ length: count + 1 }, (_, i) =>
    curvePoint({ curve, t: t0 + ((t1 - t0) * i) / count }),
  )
}

/** First t (scanning from `from` toward `to`) where the curve leaves the region `within` tests. */
export function curveExit({
  curve,
  within,
  from,
  to,
}: {
  curve: Curve
  within: (p: Point) => boolean
  from: number
  to: number
}): number {
  const steps = 64
  let inside = from
  let outside = to
  for (let i = 0; i <= steps; i++) {
    const t = from + ((to - from) * i) / steps
    if (!within(curvePoint({ curve, t }))) {
      outside = t
      break
    }
    inside = t
  }
  for (let i = 0; i < 20; i++) {
    const mid = (inside + outside) / 2
    if (within(curvePoint({ curve, t: mid }))) inside = mid
    else outside = mid
  }
  return outside
}
