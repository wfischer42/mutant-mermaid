import type { Point } from '../../core/geometry.ts'
import { bezierChain, bezierThrough, type Curve, curveBetween, curveHeading, curvePoint } from './link-arc.ts'
import { compareScores, type Score, scoreDrawing } from './cld-score.ts'
import type { Link, NamedLoop } from './model.ts'
import { wrapAngle } from './vec.ts'

/**
 * Causal loop layout v2 (`layout: v2`), see .claude/designs/cld-layout-v2.md. The drawing grows
 * from the largest loop one ear at a time: a path whose two ends are already placed, drawn as one
 * arc with its new variables spaced evenly along it. A loop meeting the drawing at one variable
 * gets a circle touching there, or a teardrop when that variable already has two circles through
 * it. Placed geometry never moves. Each step tries a few shapes and a beam search keeps the best
 * few drawings so far, scored with cld-score.ts. No randomness.
 */

/** How long a link is drawn, center to center; leaves room for labels placed afterwards. */
const LINK = 180
const MIN_R = 95
/** Smallest teardrop body, so its loop marker fits. */
const MIN_BODY = 70
const BEAM = 12
const TAU = Math.PI * 2
const DIRECTIONS = 16
/** How deep an ear's arc may bow: sagitta over chord. */
const BULGES = [0.15, 0.3, 0.5, 0.75, 1]
/**
 * How round a teardrop's sides are: its body's width against the wedge's at the same distance.
 * 1 is straight sides; lower bows them out more (and pushes the body further out on a narrow wedge).
 */
const BOW = 0.6
/** Smallest teardrop body with bowed sides: its marker can use the whole teardrop, not just the body. */
const BALLOON_BODY = MIN_BODY
/** Angle a clover petal's own variables keep from where the neighboring petals cross it. */
const CLOVER_MARGIN = (20 * Math.PI) / 180
/** Shortest link along a petal's outer arc. */
const PETAL_LINK = 0.6 * LINK
/** Clear angle kept between a teardrop and whatever else leaves its hub. */
const WEDGE_GAP = (8 * Math.PI) / 180
/** Narrowest and widest half-angle of a teardrop at its hub. */
const MIN_HALF = (12 * Math.PI) / 180
const MAX_HALF = (30 * Math.PI) / 180
/**
 * Experiment: loops off a crowded hub as eggs, smooth but for a point at the hub, in place of
 * lenses and pinched teardrops. False brings those back.
 */
const EGGS = true
/** The angle either side of its axis a two-variable loop's egg leaves its hub at. */
const EGG_HALF = (40 * Math.PI) / 180
/**
 * Experiment: a path through variables with one link in and one out is one smooth spline
 * (`smoothPaths`). False leaves each link the curve its shape gave it.
 */
const SMOOTH_PATHS = true
/** A turn where two links meet at a variable sharper than this is a kink. */
const KINK = (5 * Math.PI) / 180
/** Longest stretch of an egg's parameter one cubic follows. */
const EGG_PIECE = Math.PI / 6
const scale = (p: Point, k: number): Point => ({ x: p.x * k, y: p.y * k })
/** How much wider, at the hub, and further out a loop nesting round another one goes. */
/** How near, against its radius, a circle's center and size may come to another's: see options. */
const TWIN = 0.2
/** Least half-length of an egg inside a circle: room for its marker. */
const LOOP_ROOM = 40
/** How much a circle may grow, about its hub, to take a smaller loop inside. */
const ROOMY = 1.4
const NEST_GAP = (10 * Math.PI) / 180
const NEST_REACH = 0.5 * LINK

export type Shape =
  /** `clover`: the hub this circle is one petal of, its overlaps with the other petals intended. */
  | { kind: 'seed' | 'touch'; center: Point; r: number; loop: string; clover?: string }
  /** `chord`: a single link between two variables already placed. */
  | { kind: 'arc'; center: Point; r: number; loop: string | null; chord?: boolean }
  | { kind: 'line'; loop: string | null }
  | {
      kind: 'teardrop'
      hub: string
      body: { center: Point; r: number }
      half: number
      loop: string
      /** Drawn as an egg: the innermost of its nest's half-length and width, and how far out it is. */
      egg?: { a: number; b: number; level: number }
    }

/** Where a variable sits: on which shape, at what angle about its center (degrees, 0 = east). */
export interface Spot {
  shape: number
  angle: number | null
}

export interface V2Layout {
  positions: Map<string, Point>
  /** Each drawn link's whole curve, dot center to dot center, by link index. */
  curves: Map<number, Curve>
  shapes: Shape[]
  /** Each link's shape, by link index. */
  linkShape: Map<number, number>
  spots: Map<string, Spot[]>
  score: Score
}

type Step =
  | { kind: 'seed'; loop: NamedLoop; offset: boolean }
  | { kind: 'ear'; from: string; to: string; inner: string[]; links: number[]; loop: NamedLoop | null }
  | { kind: 'tail'; placed: string; fresh: string; link: number }
  | { kind: 'alone'; id: string }

/** The steps that build the drawing, from the graph alone: which ear comes next. */
export function earSequence({
  variables,
  links,
  loops,
  byCount,
  first = 0,
}: {
  variables: string[]
  links: Link[]
  loops: NamedLoop[]
  /** Next loop: most variables already placed (so the bigger loop goes first), not the biggest share. */
  byCount: boolean
  /** Which loop to start from, biggest first. */
  first?: number
}): Step[] {
  const placed = new Set<string>()
  const drawn = new Set<number>()
  const done = new Set<NamedLoop>()
  const steps: Step[] = []
  const usable = links.map((l, i) => (l.from !== l.to && variables.includes(l.from) && variables.includes(l.to) ? i : -1)).filter((i) => i >= 0)
  const loopOrder = (a: NamedLoop, b: NamedLoop) => {
    const shared = (loop: NamedLoop) =>
      loop.cycle.nodes.filter((id) => loops.some((o) => o !== loop && o.cycle.nodes.includes(id))).length
    return b.cycle.nodes.length - a.cycle.nodes.length || shared(b) - shared(a) || loops.indexOf(a) - loops.indexOf(b)
  }
  const seed = (loop: NamedLoop) => {
    steps.push({ kind: 'seed', loop, offset: placed.size > 0 })
    for (const id of loop.cycle.nodes) placed.add(id)
    for (const i of loop.cycle.links) drawn.add(i)
    done.add(loop)
  }
  const ear = (from: string, chain: number[], loop: NamedLoop | null) => {
    const inner = chain.slice(0, -1).map((i) => links[i].to)
    steps.push({ kind: 'ear', from, to: links[chain[chain.length - 1]].to, inner, links: chain, loop })
    for (const id of inner) placed.add(id)
    for (const i of chain) drawn.add(i)
  }
  const addLoop = (loop: NamedLoop) => {
    const { nodes, links: cycle } = loop.cycle
    const k = nodes.length
    const start = nodes.findIndex((id) => placed.has(id))
    let chain: number[] = []
    let from = nodes[start]
    for (let step = 0; step < k; step++) {
      const i = (start + step) % k
      chain.push(cycle[i])
      const next = nodes[(i + 1) % k]
      if (!placed.has(next) && step < k - 1) continue
      if (chain.some((c) => !drawn.has(c))) ear(from, chain, loop)
      chain = []
      from = next
    }
    done.add(loop)
  }
  const sorted = [...loops].sort(loopOrder)
  for (;;) {
    if (!placed.size && sorted.length) {
      seed(sorted[first] ?? sorted[0])
      continue
    }
    const touching = sorted.filter((l) => !done.has(l) && l.cycle.nodes.some((id) => placed.has(id)))
    if (touching.length) {
      const share = (l: NamedLoop) =>
        l.cycle.nodes.filter((id) => placed.has(id)).length / (byCount ? 1 : l.cycle.nodes.length)
      addLoop([...touching].sort((a, b) => share(b) - share(a) || sorted.indexOf(a) - sorted.indexOf(b))[0])
      continue
    }
    const chord = usable.find((i) => !drawn.has(i) && placed.has(links[i].from) && placed.has(links[i].to))
    if (chord !== undefined) {
      ear(links[chord].from, [chord], null)
      continue
    }
    const path = shortestPath({ links, usable, placed, drawn })
    if (path) {
      ear(links[path[0]].from, path, null)
      continue
    }
    const tail = usable.find((i) => !drawn.has(i) && (placed.has(links[i].from) || placed.has(links[i].to)))
    if (tail !== undefined) {
      const l = links[tail]
      const [p, f] = placed.has(l.from) ? [l.from, l.to] : [l.to, l.from]
      steps.push({ kind: 'tail', placed: p, fresh: f, link: tail })
      placed.add(f)
      drawn.add(tail)
      continue
    }
    const nextLoop = sorted.find((l) => !done.has(l))
    if (nextLoop) {
      seed(nextLoop)
      continue
    }
    const lone = variables.find((id) => !placed.has(id))
    if (!lone) break
    steps.push({ kind: 'alone', id: lone })
    placed.add(lone)
  }
  return steps
}

/** The shortest directed path from a placed variable through unplaced ones to a placed one. */
function shortestPath({
  links,
  usable,
  placed,
  drawn,
}: {
  links: Link[]
  usable: number[]
  placed: Set<string>
  drawn: Set<number>
}): number[] | null {
  const open = usable.filter((i) => !drawn.has(i))
  for (const startId of [...placed]) {
    const queue: { at: string; path: number[] }[] = [{ at: startId, path: [] }]
    const seen = new Set([startId])
    while (queue.length) {
      const { at, path } = queue.shift() as { at: string; path: number[] }
      for (const i of open) {
        if (links[i].from !== at) continue
        const to = links[i].to
        if (placed.has(to) && path.length) return [...path, i]
        if (placed.has(to) || seen.has(to)) continue
        seen.add(to)
        queue.push({ at: to, path: [...path, i] })
      }
    }
  }
  return null
}

/** Each variable's dot radius, and its label's size when known (for the score's label room). */
export type Radius = ((id: string) => number) & { label?: (id: string) => { w: number; h: number } | undefined }

interface State {
  pos: Map<string, Point>
  curves: Map<number, Curve>
  shapes: Shape[]
  linkShape: Map<number, number>
  spots: Map<string, Spot[]>
  score: Score | null
}

function clone(s: State): State {
  return {
    pos: new Map(s.pos),
    curves: new Map(s.curves),
    shapes: [...s.shapes],
    linkShape: new Map(s.linkShape),
    spots: new Map([...s.spots].map(([k, v]) => [k, [...v]])),
    score: null,
  }
}

const angleAbout = (p: Point, c: Point) => Math.atan2(p.y - c.y, p.x - c.x)
const at = (c: Point, r: number, a: number): Point => ({ x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r })
const deg = (a: number) => Math.round(((((a * 180) / Math.PI) % 360) + 360) % 360)

/** The arc of a circle from p0 to p1, turning clockwise on screen when `dir` is +1. */
function arcCurve({ center, r, p0, p1, dir }: { center: Point; r: number; p0: Point; p1: Point; dir: number }): Curve {
  const start = angleAbout(p0, center)
  const turn = (((angleAbout(p1, center) - start) * dir) % TAU + TAU) % TAU
  const sweep = dir * (turn || TAU)
  return { p0, p1, center, r, start, sweep, length: r * Math.abs(sweep) }
}

function lineCurve(p0: Point, p1: Point): Curve {
  return { p0, p1, center: null, r: 0, start: 0, sweep: 0, length: Math.hypot(p1.x - p0.x, p1.y - p0.y) }
}

/**
 * The arc from a to b bulging to `side` (+1 left of travel on screen) by `bulge` times the
 * chord: its circle, the way it turns, and the angle it sweeps.
 */
function bulgeArc({ a, b, side, bulge }: { a: Point; b: Point; side: number; bulge: number }) {
  const c = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const half = c / 2
  const s = bulge * c
  const r = (half * half + s * s) / (2 * s)
  const nx = (-(b.y - a.y) / c) * side
  const ny = ((b.x - a.x) / c) * side
  const apex = { x: (a.x + b.x) / 2 + nx * s, y: (a.y + b.y) / 2 + ny * s }
  const center = { x: apex.x - nx * r, y: apex.y - ny * r }
  const toApex = wrapAngle(angleAbout(apex, center) - angleAbout(a, center))
  return { center, r, dir: Math.sign(toApex) || 1, sweep: Math.abs(toApex) * 2 }
}

function note({ state, id, spot }: { state: State; id: string; spot: Spot }): void {
  state.spots.set(id, [...(state.spots.get(id) ?? []), spot])
}

/** Draws the links of a chain of variables round one circle, all on shape `shape`. */
function chainOnCircle({
  state,
  ids,
  chain,
  center,
  r,
  dir,
  shape,
}: {
  state: State
  ids: string[]
  chain: number[]
  center: Point
  r: number
  dir: number
  shape: number
}): void {
  chain.forEach((link, i) => {
    const p0 = state.pos.get(ids[i]) as Point
    const p1 = state.pos.get(ids[i + 1]) as Point
    state.curves.set(link, arcCurve({ center, r, p0, p1, dir }))
    state.linkShape.set(link, shape)
  })
  for (const id of ids) note({ state, id, spot: { shape, angle: deg(angleAbout(state.pos.get(id) as Point, center)) } })
}

/** Every way to take one step from `state`, in a fixed order. */
/**
 * The ways to draw a step, less those whose new circle nearly repeats one already drawn (center
 * and radius both within TWIN of it): two paths on what reads as one circle run on top of each
 * other. Kept only when nothing else is left.
 */
function options(args: { state: State; step: Step; links: Link[]; loops: NamedLoop[] }): State[] {
  const circle = (sh: Shape) => (sh.kind === 'teardrop' ? sh.body : sh.kind === 'line' ? null : sh)
  const apart = (s: State) =>
    !s.shapes.slice(args.state.shapes.length).some((sh) => {
      const a = circle(sh)
      return !!a && args.state.shapes.some((other) => {
        const b = circle(other)
        const r = Math.max(a.r, b?.r ?? 0)
        return !!b && Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y) < TWIN * r && Math.abs(a.r - b.r) < TWIN * r
      })
    })
  const all = [...placements({ ...args, apart }), ...insideCircles(args)]
  return all.some(apart) ? all.filter(apart) : all
}

/**
 * A loop off a hub as an egg inside a bigger loop's circle through that hub, when the two meet
 * only there: pointing from the hub to the circle's center, its far end a band short of the
 * far side, so the bigger loop's marker still fits round it.
 */
function insideCircles({ state, step, loops }: { state: State; step: Step; loops: NamedLoop[] }): State[] {
  if (step.kind !== 'ear' || step.from !== step.to || !step.inner.length) return []
  const hub = state.pos.get(step.from) as Point
  return state.shapes.flatMap((shape, index) => {
    if (shape.kind !== 'touch' && shape.kind !== 'seed') return []
    if (!(state.spots.get(step.from) ?? []).some((spot) => spot.shape === index)) return []
    const other = loops.find((l) => l.tag === shape.loop)
    if (!other || other.cycle.links.some((i) => step.links.includes(i)) || other.cycle.nodes.length <= step.inner.length + 1) return []
    // Its own variables only on this circle, it may also grow about the hub, so both markers fit.
    const own = other.cycle.nodes.filter((id) => id !== step.from)
    const alone = own.every((id) => (state.spots.get(id) ?? []).every((spot) => spot.shape === index))
    return (alone ? [1, ROOMY] : [1]).flatMap((grow) => {
      const s = clone(state)
      const scaled = (p: Point): Point => ({ x: hub.x + (p.x - hub.x) * grow, y: hub.y + (p.y - hub.y) * grow })
      const circle = { ...shape, center: scaled(shape.center), r: shape.r * grow }
      if (grow !== 1) {
        s.shapes[index] = circle
        for (const id of own) s.pos.set(id, scaled(s.pos.get(id) as Point))
        for (const [link, sh] of s.linkShape)
          if (sh === index) {
            const c = s.curves.get(link) as Curve
            s.curves.set(link, arcCurve({ center: circle.center, r: circle.r, p0: scaled(c.p0), p1: scaled(c.p1), dir: Math.sign(c.sweep) }))
          }
      }
      // Smaller than a free-standing egg may be: its marker only needs to fit.
      const a = shape.r * 0.8
      if (a < LOOP_ROOM) return []
      return [1, -1].map((sense) => {
        const t = clone(s)
        egg({ state: t, step, hub, theta: angleAbout(circle.center, hub), sense, half: EGG_HALF, nest: { a, b: a * Math.tan(EGG_HALF), level: 0 }, loop: step.loop?.tag ?? null })
        return t
      })
    })
  })
}

function placements({
  state,
  step,
  links,
  loops,
  apart,
}: {
  state: State
  step: Step
  links: Link[]
  loops: NamedLoop[]
  /** False for a placement that repeats a circle: a kind of shape that only offers those gives way. */
  apart: (s: State) => boolean
}): State[] {
  const out: State[] = []
  const pos = (id: string) => state.pos.get(id) as Point
  const bounds = () => {
    const xs = [...state.pos.values()].map((p) => p.x)
    return xs.length ? Math.max(...xs) : 0
  }
  if (step.kind === 'seed') {
    const k = step.loop.cycle.nodes.length
    // A clover's first petal: from its hub, the other variables keep to the outer arc like the
    // later petals', and every petal is this circle's size, so it must fit the busiest one.
    const hub = step.loop.cycle.nodes.findIndex((id) => cloverLoops({ id, loops }))
    const ids = hub < 0 ? step.loop.cycle.nodes : [...step.loop.cycle.nodes.slice(hub), ...step.loop.cycle.nodes.slice(0, hub)]
    const base = Math.max(MIN_R, (k * LINK) / TAU, hub < 0 ? 0 : cloverRadius({ id: ids[0], loops }))
    const span = hub < 0 ? 0 : TAU / (cloverLoops({ id: ids[0], loops })?.length ?? 1) - CLOVER_MARGIN
    const angle = (i: number) => (i === 0 ? Math.PI / 2 : -Math.PI / 2 - span + (2 * span * (i - 0.5)) / (k - 1))
    for (const scale of [1, 1.25, 1.5])
      for (const rotation of hub < 0 ? [0, Math.PI / k] : [0]) {
        const s = clone(state)
        const r = base * scale
        const center = step.offset ? { x: bounds() + LINK + r, y: 0 } : { x: 0, y: 0 }
        ids.forEach((id, i) => s.pos.set(id, at(center, r, hub < 0 ? -Math.PI / 2 + rotation + (TAU * i) / k : angle(i))))
        const shape = s.shapes.push({ kind: 'seed', center, r, loop: step.loop.tag }) - 1
        chainOnCircle({ state: s, ids: [...ids, ids[0]], chain: step.loop.cycle.links, center, r, dir: 1, shape })
        out.push(s)
      }
    return out
  }
  if (step.kind === 'alone') {
    const s = clone(state)
    s.pos.set(step.id, { x: bounds() + LINK, y: 0 })
    note({ state: s, id: step.id, spot: { shape: -1, angle: null } })
    return [s]
  }
  if (step.kind === 'tail') {
    const hub = pos(step.placed)
    for (let d = 0; d < DIRECTIONS; d++) {
      const s = clone(state)
      const p = at(hub, LINK, (TAU * d) / DIRECTIONS)
      s.pos.set(step.fresh, p)
      const l = links[step.link]
      s.curves.set(step.link, lineCurve(s.pos.get(l.from) as Point, s.pos.get(l.to) as Point))
      const shape = s.shapes.push({ kind: 'line', loop: null }) - 1
      s.linkShape.set(step.link, shape)
      note({ state: s, id: step.fresh, spot: { shape, angle: null } })
      out.push(s)
    }
    return out
  }
  const loop = step.loop?.tag ?? null
  if (step.from !== step.to) {
    const a = pos(step.from)
    const b = pos(step.to)
    const m = step.inner.length
    // A loop from a teardrop's hub to a variable on that teardrop splits it, across its body.
    const splits = state.shapes.flatMap((shape, index) => {
      if (shape.kind !== 'teardrop' || !m) return []
      const on = (id: string) => (state.spots.get(id) ?? []).some((spot) => spot.shape === index)
      const hubEnd = step.from === shape.hub ? step.to : step.to === shape.hub ? step.from : null
      return hubEnd !== null && on(hubEnd) ? [shape] : []
    })
    for (const shape of splits)
      for (const lean of [0, 0.15, -0.15]) {
        const s = clone(state)
        split({ state: s, step, hub: pos(shape.hub), body: shape.body, lean, loop })
        out.push(s)
      }
    if (splits.length) return out
    // An ear with variables of its own may also swing past a semicircle, to wrap round a loop.
    for (const side of [1, -1])
      for (const bulge of m ? [...BULGES, 1.25, 1.5, 2] : BULGES) {
        const arc = bulgeArc({ a, b, side, bulge })
        if (m && (arc.r * arc.sweep) / (m + 1) < LINK * 0.6) continue
        const s = clone(state)
        const start = angleAbout(a, arc.center)
        step.inner.forEach((id, i) => s.pos.set(id, at(arc.center, arc.r, start + (arc.dir * arc.sweep * (i + 1)) / (m + 1))))
        const shape = s.shapes.push({ kind: 'arc', center: arc.center, r: arc.r, loop, chord: m === 0 }) - 1
        chainOnCircle({ state: s, ids: [step.from, ...step.inner, step.to], chain: step.links, ...arc, shape })
        out.push(s)
      }
    // Concentric with a teardrop's body both ends are on, round it; or, for loops grouped
    // together, with a circle, the bigger loop outside, in preference to anything else.
    const rings: State[] = []
    state.shapes.forEach((shape, index) => {
      const grouped = together({ loops, a: loop, b: shape.loop })
      const body = shape.kind === 'teardrop' ? shape.body : grouped && (shape.kind === 'seed' || shape.kind === 'touch') ? shape : null
      if (!body) return
      const on = (id: string) =>
        (shape.kind === 'teardrop' && id === shape.hub) || (state.spots.get(id) ?? []).some((spot) => spot.shape === index)
      if (!m || !on(step.from) || !on(step.to)) return
      // The bigger loop goes outside: a smaller one rings a circle from inside.
      const size = (tag: string | null) => loops.find((l) => l.tag === tag)?.cycle.nodes.length ?? 0
      const inside = shape.kind !== 'teardrop' && size(loop) < size(shape.loop)
      // Rings inside a circle fill it from the outside in.
      const depth = state.shapes.filter((r) => r.kind === 'arc' && r.r < body.r && Math.hypot(r.center.x - body.center.x, r.center.y - body.center.y) < 1).length
      for (const gap of inside ? [-0.3 - 0.25 * depth] : [0.5, 0.8]) {
        const s = clone(state)
        if (wrap({ state: s, step, body, gap: gap * LINK, loop })) (grouped ? rings : out).push(s)
      }
    })
    return rings.length ? rings : out
  }
  const hub = pos(step.from)
  const shapesThrough = [...new Set((state.spots.get(step.from) ?? []).map((spot) => spot.shape))]
  const through = shapesThrough.length
  const m = step.inner.length
  // Loops through this hub, all told and still to place. A touching circle takes half the room
  // round the hub, so with three or more loops through it every loop after the seed is a
  // teardrop, each in its own slice of the free room.
  const total = loops.filter((l) => l.cycle.nodes.includes(step.from)).length
  const placed = new Set(shapesThrough.map((i) => state.shapes[i].loop))
  const remaining = Math.max(1, total - placed.size)
  const later = loops.filter((l) => l !== step.loop && l.cycle.nodes.includes(step.from) && !placed.has(l.tag))
  // Three or more loops meeting only at this hub: a clover, equal circles through it, evenly round.
  const hubLoops = cloverLoops({ id: step.from, loops })
  const circles = shapesThrough.map((i) => state.shapes[i])
  if (m > 0 && hubLoops && circles.length && circles.every((c) => c.kind === 'seed' || c.kind === 'touch')) {
    const petals = circles as Extract<Shape, { kind: 'seed' | 'touch' }>[]
    const n = hubLoops.length
    const alpha = TAU / n
    const theta0 = angleAbout(petals[0].center, hub)
    // Each petal's own variables keep to its outer arc, clear of where its neighbors cross it.
    const span = alpha - CLOVER_MARGIN
    // Equal petals: the first circle's size, if it leaves this loop's links long enough.
    const r = petals[0].r
    for (let k = 1; k < n && (2 * span * r) / m >= PETAL_LINK; k++) {
      const theta = theta0 + alpha * k
      if (petals.some((c) => Math.abs(wrapAngle(angleAbout(c.center, hub) - theta)) < alpha / 2)) continue
      for (const dir of [1, -1]) {
        const s = clone(state)
        const center = at(hub, r, theta)
        step.inner.forEach((id, j) => s.pos.set(id, at(center, r, theta + dir * (-span + (2 * span * (j + 0.5)) / m))))
        for (const i of shapesThrough) s.shapes[i] = { ...(s.shapes[i] as (typeof petals)[number]), clover: step.from }
        const shape = s.shapes.push({ kind: 'touch', center, r, loop: loop ?? '', clover: step.from }) - 1
        chainOnCircle({ state: s, ids: [step.from, ...step.inner, step.to], chain: step.links, center, r, dir, shape })
        out.push(s)
      }
    }
    if (out.some(apart)) return out
  }
  // Round every loop grouped with this one, already here and sharing only this hub: an egg on
  // their axis, wider and longer than all of them, so they nest like eggs in a box.
  const partners = loops.filter(
    (other) =>
      other !== step.loop &&
      together({ loops, a: loop, b: other.tag }) &&
      placed.has(other.tag) &&
      !other.cycle.links.some((i) => step.links.includes(i)) &&
      other.cycle.nodes.filter((id) => step.loop?.cycle.nodes.includes(id)).length === 1,
  )
  // The innermost partner's egg, traced outward a band per level: one family of nested shapes.
  const eggs = state.shapes.flatMap((sh) =>
    sh.kind === 'teardrop' && sh.egg && sh.hub === step.from && partners.some((o) => o.tag === sh.loop) ? [sh] : [],
  )
  const core = eggs.find((sh) => sh.egg?.level === 0)
  if (m > 0 && core?.egg) {
    const level = Math.max(...eggs.map((sh) => sh.egg?.level ?? 0)) + 1
    for (const sense of [1, -1]) {
      const s = clone(state)
      egg({ state: s, step, hub, theta: angleAbout(core.body.center, hub), sense, half: core.half, nest: { ...core.egg, level }, loop })
      out.push(s)
    }
  }
  if (out.some(apart)) return out
  // A crowded hub may still have about half a turn free: room for a touching circle there.
  const crowded = through >= 2 || total > 2
  // Grouped loops still to come that share only this hub nest round this one, so it starts narrow.
  const nestedRound = later.some((l) => together({ loops, a: loop, b: l.tag }) && !l.cycle.links.some((i) => step.links.includes(i)) && l.cycle.nodes.filter((id) => step.loop?.cycle.nodes.includes(id)).length === 1)
  if (crowded && m > 0 && !nestedRound)
    for (const [start, width] of freeGaps({ state, hub: step.from, links }))
      if (width >= Math.PI - 3 * WEDGE_GAP)
        for (const sense of [1, -1]) {
          const s = clone(state)
          touch({ state: s, step, hub, theta: start + width / 2, sense, shift: 0, loop: loop ?? '' })
          out.push(s)
        }
  // Circles where they fit; pinched or lens shapes only where they don't.
  if (out.some(apart)) return out
  if (m > 1 && crowded) {
    for (const [start, width] of freeGaps({ state, hub: step.from, links })) {
      const slice = width / remaining
      const half = Math.min(MAX_HALF, slice / 2 - WEDGE_GAP)
      if (half < MIN_HALF) continue
      // When every loop still to come off this hub shares a link with this one, so can nest
      // inside it, it may also take the whole gap, nearly round.
      const nests = later.length > 0 && later.every((l) => step.links.some((i) => l.cycle.links.includes(i)))
      if (nests)
        for (const sense of [1, -1])
          for (const neck of [1, 1.5]) {
            const s = clone(state)
            const wide = Math.min(Math.PI / 2 - WEDGE_GAP, width / 2 - WEDGE_GAP)
            teardrop({ state: s, step, hub, theta: start + width / 2, half: wide, sense, neck, loop: loop ?? '' })
            out.push(s)
          }
      const thetas = [start + WEDGE_GAP + half, start + width - WEDGE_GAP - half]
      for (const theta of thetas.filter((t, i) => i === 0 || Math.abs(wrapAngle(t - thetas[0])) > 0.02))
        for (const sense of [1, -1]) {
          for (const neck of [1, 1.5]) {
            const s = clone(state)
            if (EGGS) {
              egg({ state: s, step, hub, theta, sense, half, stretch: neck, loop })
            } else teardrop({ state: s, step, hub, theta, half, sense, neck, loop: loop ?? '' })
            out.push(s)
          }
        }
    }
    if (out.some(apart)) return out
  }
  for (const theta of hubDirections({ hub, shapes: shapesThrough.map((i) => state.shapes[i]) }))
    for (const sense of [1, -1])
    // A touching circle's own variables may slide round it together, a quarter-gap either way.
    for (const shift of through < 2 && !(m === 1 && total > 2) ? [0, 0.25, -0.25] : [0]) {
      const s = clone(state)
      if (m === 1 && (through >= 2 || total > 2) && EGGS) egg({ state: s, step, hub, theta, sense, half: EGG_HALF, stretch: nestedRound ? 1.4 : 0.8, loop })
      else if (m === 1 && (through >= 2 || total > 2)) {
        s.pos.set(step.inner[0], at(hub, LINK, theta))
        step.links.forEach((link) => {
          const l = links[link]
          const arc = bulgeArc({ a: s.pos.get(l.from) as Point, b: s.pos.get(l.to) as Point, side: sense, bulge: 0.3 })
          const shape = s.shapes.push({ kind: 'arc', center: arc.center, r: arc.r, loop }) - 1
          chainOnCircle({ state: s, ids: [l.from, l.to], chain: [link], ...arc, shape })
        })
      } else if (through < 2) touch({ state: s, step, hub, theta, sense, shift, loop: loop ?? '' })
      else teardrop({ state: s, step, hub, theta, half: Math.PI / 6, sense, loop: loop ?? '' })
      out.push(s)
    }
  return out
}

/**
 * An egg's outline in its own frame, x along the axis from the hub (s = 0) to the far end
 * (s = π). Its width there, b·sin s·sin(s/2), meets the hub in a point whose sides leave at
 * atan(b/a) either side of the axis, and y/x = (b/a)·cos(s/2) never exceeds that, so the whole
 * egg sits inside that wedge.
 */
function eggAt({ a, b, s }: { a: number; b: number; s: number }): { x: number; y: number; dx: number; dy: number } {
  const [c, n, ch, sh] = [Math.cos(s), Math.sin(s), Math.cos(s / 2), Math.sin(s / 2)]
  return { x: a * (1 - c), y: b * n * sh, dx: a * n, dy: b * (c * sh + 0.5 * n * ch) }
}

/**
 * An egg pushed out along its normal by `off`·sin²(s/2): the full band at its far end, tapering to
 * nothing at the hub (as fast as the egg itself, so its sides leave the hub a little wider).
 */
function nestedAt({ a, b, off, s }: { a: number; b: number; off: number; s: number }): { x: number; y: number } {
  const e = eggAt({ a, b, s: Math.min(TAU - 1e-4, Math.max(1e-4, s)) })
  const t = Math.hypot(e.dx, e.dy)
  const w = off * Math.sin(s / 2) ** 2
  const at = eggAt({ a, b, s })
  return { x: at.x - (e.dy / t) * w, y: at.y + (e.dx / t) * w }
}

/** An egg's half-length and width for `m` variables besides its hub. */
function eggSize({ m, aspect, stretch = 1 }: { m: number; aspect: number; stretch?: number }) {
  let perimeter = 0
  for (let i = 1; i <= 96; i++) {
    const [p, q] = [eggAt({ a: 1, b: aspect, s: (TAU * (i - 1)) / 96 }), eggAt({ a: 1, b: aspect, s: (TAU * i) / 96 })]
    perimeter += Math.hypot(q.x - p.x, q.y - p.y)
  }
  // Links about LINK long, and the egg no shorter than a touching circle's width.
  const a = Math.max(((m + 1) * LINK * 0.85 * stretch) / perimeter, MIN_R)
  return { a, b: a * aspect }
}

/**
 * A loop off a hub as an egg: a smooth oval along `theta`, its narrow end at the hub, its own
 * variables spaced evenly round it, each link the cubic Bézier that follows the egg between them.
 */
function egg({
  state,
  step,
  hub,
  theta,
  sense,
  half,
  stretch = 1,
  nest,
  loop,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  hub: Point
  theta: number
  sense: number
  /** The angle either side of `theta` its sides leave the hub at; the egg stays within it. */
  half: number
  /** Scales its length, so its links run longer. */
  stretch?: number
  /** Nested round others: the innermost egg's size, traced out this many bands (see nestedAt). */
  nest?: { a: number; b: number; level: number }
  loop: string | null
}): void {
  const m = step.inner.length
  const { a, b } = nest ?? eggSize({ m, aspect: Math.tan(half), stretch })
  const off = (nest?.level ?? 0) * NEST_REACH
  const at = (s: number) => (off ? nestedAt({ a, b, off, s }) : eggAt({ a, b, s }))
  // Its direction of travel, numerically, so nested outlines need no formula of their own.
  const slope = (s: number) => {
    const [p, q] = [at(s - 1e-4), at(s + 1e-4)]
    return { dx: (q.x - p.x) / 2e-4, dy: (q.y - p.y) / 2e-4 }
  }
  const steps = 96
  const lengths = [0]
  for (let i = 1; i <= steps; i++) {
    const [p, q] = [at((TAU * (i - 1)) / steps), at((TAU * i) / steps)]
    lengths.push(lengths[i - 1] + Math.hypot(q.x - p.x, q.y - p.y))
  }
  const u = { x: Math.cos(theta), y: Math.sin(theta) }
  const v = { x: -u.y * sense, y: u.x * sense }
  const world = (p: { x: number; y: number }): Point => ({ x: hub.x + p.x * u.x + p.y * v.x, y: hub.y + p.x * u.y + p.y * v.y })
  // The parameter at each variable: evenly round by arc length, the hub at 0.
  const total = lengths[steps]
  const params = [0, ...step.inner.map((_, j) => {
    const want = (total * (j + 1)) / (m + 1)
    const i = lengths.findIndex((l) => l >= want)
    return (TAU * (i - 1 + (want - lengths[i - 1]) / (lengths[i] - lengths[i - 1] || 1))) / steps
  }), TAU]
  step.inner.forEach((id, j) => state.pos.set(id, world(at(params[j + 1]))))
  const tip = at(Math.PI).x
  const center = world({ x: tip / 2, y: 0 })
  const r = Math.max(...Array.from({ length: 32 }, (_, i) => at((Math.PI * (i + 0.5)) / 32).y))
  const corner = at(1e-3)
  // Shown as a teardrop on its hub, with the room it takes there for later loops to keep off.
  const shape =
    state.shapes.push({
      kind: 'teardrop',
      hub: step.from,
      body: { center, r },
      half: Math.atan2(corner.y, corner.x),
      loop: loop ?? '',
      egg: { a, b, level: nest?.level ?? 0 },
    }) - 1
  const dir = (e: { dx: number; dy: number }) => ({ x: e.dx * u.x + e.dy * v.x, y: e.dx * u.y + e.dy * v.y })
  const unit = (p: { x: number; y: number }) => ({ dx: p.x / Math.hypot(p.x, p.y), dy: p.y / Math.hypot(p.x, p.y) })
  step.links.forEach((link, i) => {
    // The egg between two variables as short cubics, each Hermite-fitted to the egg over at most
    // EGG_PIECE of its parameter, so the link bends as gradually as the egg does.
    const [from, to] = [params[i], params[i + 1]]
    const count = Math.max(1, Math.ceil((to - from) / EGG_PIECE))
    const cuts = Array.from({ length: count + 1 }, (_, j) => from + ((to - from) * j) / count)
    const knots = cuts.map((c) => world(at(c)))
    const ctrl = cuts.slice(1).map((s1, j): [Point, Point] => {
      const s0 = cuts[j]
      const [p0, p1] = [knots[j], knots[j + 1]]
      // Handles as for a circle arc of that turn; at the hub, where the egg stops, along its
      // point's sides, a third of the chord long.
      const k = (4 / 3) * Math.tan((s1 - s0) / 4)
      const third = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 3
      const d0 = s0 === 0 ? scale(dir(unit(at(1e-3))), third) : scale(dir(slope(s0)), k)
      const d1 = s1 === TAU ? scale(dir(unit(at(TAU - 1e-3))), -third) : scale(dir(slope(s1)), k)
      return [
        { x: p0.x + d0.x, y: p0.y + d0.y },
        { x: p1.x - d1.x, y: p1.y - d1.y },
      ]
    })
    state.curves.set(link, bezierChain({ knots, ctrl }))
    state.linkShape.set(link, shape)
  })
  for (const id of step.inner) note({ state, id, spot: { shape, angle: deg(angleAbout(state.pos.get(id) as Point, center)) } })
  note({ state, id: step.from, spot: { shape, angle: null } })
}

/** A loop as a circle touching its hub, its center `theta` from it, its variables evenly round. */
function touch({
  state,
  step,
  hub,
  theta,
  sense,
  shift,
  loop,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  hub: Point
  theta: number
  sense: number
  /** Slides the variables round together, in steps between them. */
  shift: number
  loop: string
}): void {
  const m = step.inner.length
  const r = Math.max(MIN_R, ((m + 1) * LINK) / TAU)
  const center = at(hub, r, theta)
  step.inner.forEach((id, j) => state.pos.set(id, at(center, r, theta + Math.PI + (sense * TAU * (j + 1 + shift)) / (m + 1))))
  const shape = state.shapes.push({ kind: 'touch', center, r, loop }) - 1
  chainOnCircle({ state, ids: [step.from, ...step.inner, step.to], chain: step.links, center, r, dir: sense, shape })
}

/**
 * Directions to try for a loop hanging off a hub: straight out from each circle already through
 * it (so a new circle touches that one exactly) and along each one's tangent there (the narrow
 * free wedges between touching circles), then evenly round.
 */
function hubDirections({ hub, shapes }: { hub: Point; shapes: Shape[] }): number[] {
  const exact = shapes.flatMap((shape) => {
    const center = shape.kind === 'teardrop' ? shape.body.center : 'center' in shape ? shape.center : null
    if (!center) return []
    const out = angleAbout(hub, center)
    return shape.kind === 'teardrop' ? [] : [out, out + Math.PI / 2, out - Math.PI / 2]
  })
  const even = Array.from({ length: DIRECTIONS }, (_, d) => (TAU * d) / DIRECTIONS)
  return [...exact, ...even].filter(
    (a, i, all) => all.findIndex((b) => Math.abs(wrapAngle(a - b)) < 0.02) === i,
  )
}

/**
 * The free room round a hub, as [start, width] angle ranges: what's left after each full circle
 * through it (the half-plane on its center's side), each teardrop hung on it (its wedge) and
 * each other link leaving it (its heading, plus a margin).
 */
function freeGaps({ state, hub, links }: { state: State; hub: string; links: Link[] }): [number, number][] {
  const p = state.pos.get(hub) as Point
  const taken: [number, number][] = []
  for (const spot of state.spots.get(hub) ?? []) {
    const shape = state.shapes[spot.shape]
    if (!shape) continue
    if (shape.kind === 'seed' || shape.kind === 'touch') taken.push([angleAbout(shape.center, p), Math.PI / 2])
    else if (shape.kind === 'teardrop' && shape.hub === hub) taken.push([angleAbout(shape.body.center, p), shape.half + WEDGE_GAP])
    else if (shape.kind === 'teardrop') taken.push([angleAbout(shape.body.center, p), Math.PI / 2])
  }
  for (const [index, curve] of state.curves) {
    const l = links[index]
    if (l.from === hub) taken.push([curveHeading({ curve, t: 0 }), WEDGE_GAP])
    if (l.to === hub) taken.push([curveHeading({ curve, t: 1 }) + Math.PI, WEDGE_GAP])
  }
  if (!taken.length) return [[0, TAU]]
  const spans = taken
    .map(([c, w]) => [(((c - w) % TAU) + TAU) % TAU, 2 * w] as [number, number])
    .sort((a, b) => a[0] - b[0])
  // Walk round once from the first span's start, tracking how far the taken room reaches.
  const gaps: [number, number][] = []
  const origin = spans[0][0]
  let reach = origin + spans[0][1]
  for (const [start, width] of [...spans.slice(1), [origin + TAU, 0] as [number, number]]) {
    if (start > reach) gaps.push([reach, start - reach])
    reach = Math.max(reach, start + width)
  }
  return gaps
}

/**
 * A loop hanging off a hub that already has two circles through it: its own variables round a
 * body circle that misses the hub, joined to it by two spokes leaving the hub `half` either side
 * of `theta`. The spokes bow outward: each is an arc on a circle holding the body and touching it
 * where they meet, so the whole loop is convex, a circle pinched to a point at the hub. When
 * that would put the body too far out, it hangs on the two straight tangent lines instead.
 */
function teardrop({
  state,
  step,
  hub,
  theta,
  half,
  sense,
  neck = 1,
  loop,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  hub: Point
  theta: number
  /** Half the angle between the two spokes at the hub. */
  half: number
  sense: number
  /** Spoke length in LINKs. */
  neck?: number
  loop: string
}): void {
  // The body `neck` LINKs out, with room for m - 1 links of LINK on its far side, BOW times as
  // wide as the wedge there. A narrow wedge bows less rather than pushing the body further out,
  // down to nearly straight; only then does the body move out.
  const need = Math.max(BALLOON_BODY, ((step.inner.length - 1) * LINK) / (1.2 * Math.PI))
  const bow = Math.min(0.9, Math.max(BOW, need / (neck * LINK * Math.sin(half))))
  const reach = Math.max(neck * LINK, need / (bow * Math.sin(half)))
  if (reach < 4 * LINK) {
    balloon({ state, step, hub, theta, half, sense, loop, rho: Math.max(need, bow * reach * Math.sin(half)), d: reach })
    return
  }
  const m = step.inner.length
  // Tangent lines at least LINK long, the body's far arc (π + 2·half of it) long enough for
  // m - 1 links of LINK each, and the body no smaller than MIN_BODY.
  const tan = Math.tan(half)
  const t = Math.max(LINK, ((m - 1) * LINK) / (tan * (Math.PI + 2 * half)), MIN_BODY / tan)
  const rho = t * tan
  const d = t / Math.cos(half)
  const alpha = Math.PI / 2 - half
  const center = at(hub, d, theta)
  const first = theta + Math.PI + sense * alpha
  const sweep = TAU - 2 * alpha
  step.inner.forEach((id, j) => state.pos.set(id, at(center, rho, first + (sense * sweep * j) / (m - 1))))
  const shape =
    state.shapes.push({ kind: 'teardrop', hub: step.from, body: { center, r: rho }, half, loop }) - 1
  const ids = [step.from, ...step.inner, step.to]
  step.links.forEach((link, i) => {
    const p0 = state.pos.get(ids[i]) as Point
    const p1 = state.pos.get(ids[i + 1]) as Point
    const onBody = i > 0 && i < step.links.length - 1
    state.curves.set(link, onBody ? arcCurve({ center, r: rho, p0, p1, dir: sense }) : lineCurve(p0, p1))
    state.linkShape.set(link, shape)
  })
  for (const id of step.inner) note({ state, id, spot: { shape, angle: deg(angleAbout(state.pos.get(id) as Point, center)) } })
  note({ state, id: step.from, spot: { shape, angle: null } })
}

function balloon({
  state,
  step,
  hub,
  theta,
  half,
  sense,
  loop,
  rho,
  d,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  hub: Point
  theta: number
  half: number
  sense: number
  loop: string
  rho: number
  d: number
}): void {
  const m = step.inner.length
  const center = at(hub, d, theta)
  // Each spoke's circle: tangent to its hub heading, on the wedge's side, holding the body and
  // touching it from inside, so the spoke bows outward like the body does.
  const spoke = (side: number) => {
    const psi = theta + side * half
    const n = { x: Math.cos(psi - (side * Math.PI) / 2), y: Math.sin(psi - (side * Math.PI) / 2) }
    const R = (d * d - rho * rho) / (2 * (d * Math.sin(half) - rho))
    const c = { x: hub.x + R * n.x, y: hub.y + R * n.y }
    const touch = at(c, R, angleAbout(center, c))
    return { c, R, touch, psi }
  }
  // The first variable sits on the side the body's links run away from, as with straight spokes.
  const near = theta + Math.PI + sense * (Math.PI / 2 - half)
  const [first, last] = [spoke(1), spoke(-1)].sort(
    (a, b) => Math.abs(wrapAngle(angleAbout(a.touch, center) - near)) - Math.abs(wrapAngle(angleAbout(b.touch, center) - near)),
  )
  const a0 = angleAbout(first.touch, center)
  const sweep = ((((angleAbout(last.touch, center) - a0) * sense) % TAU) + TAU) % TAU
  step.inner.forEach((id, j) => state.pos.set(id, at(center, rho, a0 + (sense * sweep * j) / (m - 1))))
  const shape = state.shapes.push({ kind: 'teardrop', hub: step.from, body: { center, r: rho }, half, loop }) - 1
  // An arc on a spoke's circle, turning whichever way leaves the hub along its heading.
  const onSpoke = ({ c, R, psi }: ReturnType<typeof spoke>, p0: Point, p1: Point, out: boolean) => {
    const dir = Math.abs(wrapAngle(angleAbout(hub, c) + Math.PI / 2 - psi)) < Math.PI / 2 ? 1 : -1
    return arcCurve({ center: c, r: R, p0, p1, dir: out ? dir : -dir })
  }
  const ids = [step.from, ...step.inner, step.to]
  step.links.forEach((link, i) => {
    const p0 = state.pos.get(ids[i]) as Point
    const p1 = state.pos.get(ids[i + 1]) as Point
    const curve =
      i === 0
        ? onSpoke(first, p0, p1, true)
        : i === step.links.length - 1
          ? onSpoke(last, p0, p1, false)
          : arcCurve({ center, r: rho, p0, p1, dir: sense })
    state.curves.set(link, curve)
    state.linkShape.set(link, shape)
  })
  for (const id of step.inner) note({ state, id, spot: { shape, angle: deg(angleAbout(state.pos.get(id) as Point, center)) } })
  note({ state, id: step.from, spot: { shape, angle: null } })
}

/**
 * An ear between a teardrop's hub and a variable on it (or two of its variables), wrapped round
 * the teardrop's body the long way: its own variables on a circle `gap` outside the body, with
 * the same center, and its end links meeting that circle tangentially. Concentric with the
 * teardrop, so the bigger loop sits round the smaller one. False when its links would be too short.
 */
function wrap({
  state,
  step,
  body,
  gap,
  loop,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  body: { center: Point; r: number }
  gap: number
  loop: string | null
}): boolean {
  const { center } = body
  const r = body.r + gap
  const m = step.inner.length
  const a0 = angleAbout(state.pos.get(step.from) as Point, center)
  const a1 = angleAbout(state.pos.get(step.to) as Point, center)
  // The long way round, past the body's far side.
  const dir = ((((a1 - a0) % TAU) + TAU) % TAU) > Math.PI ? 1 : -1
  const travel = ((((a1 - a0) * dir) % TAU) + TAU) % TAU
  if ((r * travel) / (m + 1) < LINK * 0.6) return false
  step.inner.forEach((id, j) => state.pos.set(id, at(center, r, a0 + (dir * travel * (j + 1)) / (m + 1))))
  const shape = state.shapes.push({ kind: 'arc', center, r, loop }) - 1
  const ids = [step.from, ...step.inner, step.to]
  const tangent = (id: string) => angleAbout(state.pos.get(id) as Point, center) + (dir * Math.PI) / 2
  step.links.forEach((link, i) => {
    const p0 = state.pos.get(ids[i]) as Point
    const p1 = state.pos.get(ids[i + 1]) as Point
    const chord = Math.atan2(p1.y - p0.y, p1.x - p0.x)
    const first = i === 0
    const last = i === step.links.length - 1
    // A circle arc tangent to the wrap circle at its end on it.
    const curve =
      first && last
        ? lineCurve(p0, p1)
        : first
          ? curveBetween({ from: p0, to: p1, start: 2 * chord - tangent(ids[i + 1]), end: tangent(ids[i + 1]) })
          : last
            ? curveBetween({ from: p0, to: p1, start: tangent(ids[i]), end: 2 * chord - tangent(ids[i]) })
            : arcCurve({ center, r, p0, p1, dir })
    state.curves.set(link, curve)
    state.linkShape.set(link, shape)
  })
  for (const id of ids) note({ state, id, spot: { shape, angle: deg(angleAbout(state.pos.get(id) as Point, center)) } })
  return true
}

/**
 * An ear from a teardrop's hub to a variable on it (or back), across the teardrop's body: one
 * circle arc leaving the hub toward the body's center, so it splits the pinch evenly, with the
 * ear's own variables spaced along it.
 */
function split({
  state,
  step,
  hub,
  body,
  lean,
  loop,
}: {
  state: State
  step: Extract<Step, { kind: 'ear' }>
  hub: Point
  body: { center: Point; r: number }
  /** Turn from straight at the body's center, radians, so the split can sit off-middle. */
  lean: number
  loop: string | null
}): void {
  const m = step.inner.length
  const out = angleAbout(body.center, hub) + lean
  const a = state.pos.get(step.from) as Point
  const b = state.pos.get(step.to) as Point
  const chord = Math.atan2(b.y - a.y, b.x - a.x)
  // Tangent to `out` at the hub, whichever end that is.
  const fromHub = Math.hypot(a.x - hub.x, a.y - hub.y) < 1e-6
  const heading = fromHub ? out : out + Math.PI
  const arc = fromHub
    ? curveBetween({ from: a, to: b, start: heading, end: 2 * chord - heading })
    : curveBetween({ from: a, to: b, start: 2 * chord - heading, end: heading })
  step.inner.forEach((id, i) => state.pos.set(id, curvePoint({ curve: arc, t: (i + 1) / (m + 1) })))
  const shape = arc.center
    ? state.shapes.push({ kind: 'arc', center: arc.center, r: arc.r, loop }) - 1
    : state.shapes.push({ kind: 'line', loop }) - 1
  const ids = [step.from, ...step.inner, step.to]
  step.links.forEach((link, i) => {
    const p0 = state.pos.get(ids[i]) as Point
    const p1 = state.pos.get(ids[i + 1]) as Point
    state.curves.set(link, arc.center ? arcCurve({ center: arc.center, r: arc.r, p0, p1, dir: Math.sign(arc.sweep) }) : lineCurve(p0, p1))
    state.linkShape.set(link, shape)
  })
  for (const id of ids)
    note({ state, id, spot: { shape, angle: arc.center ? deg(angleAbout(state.pos.get(id) as Point, arc.center)) : null } })
}

function scoreState({
  state,
  links,
  loops,
  radius,
  firstOnly = false,
  rounding = false,
  sprawl = true,
}: {
  state: State
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
  firstOnly?: boolean
  /** Count chords cutting through loops: the final pass only (see goRound). */
  rounding?: boolean
  sprawl?: boolean
}): Score {
  const nodes = [...state.pos].map(([id, p]) => ({ id, x: p.x, y: p.y, r: radius(id), label: radius.label?.(id) }))
  const drawnLinks = [...state.curves].map(([i, curve]) => ({
    from: links[i].from,
    to: links[i].to,
    curve,
    // Only chords: bowing one out places nothing, so it can't crowd later steps.
    free: rounding && (state.shapes[state.linkShape.get(i) ?? -1] as { chord?: boolean } | undefined)?.chord === true,
    petal: (state.shapes[state.linkShape.get(i) ?? -1] as { clover?: string } | undefined)?.clover,
  }))
  // In the order they were finished: links are drawn in insertion order.
  const drawn = [...state.curves.keys()]
  const finished = (l: NamedLoop) => Math.max(...l.cycle.links.map((i) => drawn.indexOf(i)))
  const closed = loops
    .filter((l) => l.cycle.links.every((i) => state.curves.has(i)))
    .sort((a, b) => finished(a) - finished(b))
    .map((l) => l.cycle.nodes)
  const pending = links.filter((l, i) => !state.curves.has(i) && state.pos.has(l.from) && state.pos.has(l.to))
  return scoreDrawing({ nodes, links: drawnLinks, loops: closed, firstOnly, pending, sprawl })
}

/** Lays out a causal loop diagram the v2 way; deterministic for a given model. */
export function layoutV2({
  variables,
  links,
  loops,
  radius,
}: {
  variables: string[]
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
}): V2Layout {
  // Both orders of adding loops (most variables placed, biggest share placed), when they
  // differ; the better drawing wins.
  const [byCount, byShare] = [true, false].map((byCount) => earSequence({ variables, links, loops, byCount }))
  const KEYS = ['kind', 'from', 'to', 'links', 'link', 'id', 'placed', 'fresh', 'offset']
  const orders = JSON.stringify(byCount, KEYS) === JSON.stringify(byShare, KEYS) ? [byCount] : [byCount, byShare]
  const better = (a: State, b: State | null) => (b && compareScores(b.score as Score, a.score as Score) < 0 ? b : a)
  // Searches give drawings before their final pass (goRound), which is costly: only the two
  // that score best as found get it.
  const finish = (found: (State | null)[]) => {
    const ranked = found
      .flatMap((s) => (s ? [{ s, score: scoreState({ state: s, links, loops, radius, rounding: true }) }] : []))
      .sort((a, b) => compareScores(a.score, b.score))
    return ranked.slice(0, 2).map(({ s }) => goRound({ state: s, links, loops, radius }))
  }
  // Each order, holding loops close to the variables; the better drawing wins.
  let best = finish(orders.map((steps) => search({ steps, links, loops, radius, sprawl: true }))).reduce(better)
  // Early on, reaching far out can leave room later loops need: when the drawing still
  // misleads somewhere (tier 1), try again free to sprawl.
  if ((best.score as Score).tiers[0].some((v) => v > 0))
    best = finish([search({ steps: byCount, links, loops, radius, sprawl: false })]).reduce(better, best)
  // Still misleading or sprawling: start from the next biggest loops instead. Starting from the
  // biggest can leave a shortcut between its variables to swing right round it.
  const flawed = (x: State) => {
    const { tiers, measures } = x.score as Score
    return tiers[0].some((v) => v > 0) || measures.oversize + measures.far > 0
  }
  if (flawed(best)) {
    const found = [1, 2, 3]
      .filter((first) => first < loops.length)
      // By share only: by count from another start won about as often, at twice the time.
      .map((first) => search({ steps: earSequence({ variables, links, loops, byCount: false, first }), links, loops, radius, sprawl: true }))
    best = finish(found).reduce(better, best)
  }
  best = slide({ state: best, links, loops, radius })
  best = shrink({ state: best, links, loops, radius })
  if (SMOOTH_PATHS) {
    // Kept unless it makes the drawing worse where it misleads or crowds (tiers 1 and 2).
    const smooth = { ...best, curves: smoothPaths({ curves: best.curves, links }) }
    smooth.score = scoreState({ state: smooth, links, loops, radius })
    const first = (x: Score) => ({ ...x, tiers: x.tiers.slice(0, 2) })
    if (compareScores(first(smooth.score), first(best.score as Score)) <= 0) best = smooth
  }
  return {
    positions: best.pos,
    curves: best.curves,
    shapes: best.shapes,
    linkShape: best.linkShape,
    spots: best.spots,
    score: best.score as Score,
  }
}

/**
 * Paths through variables with one link in and one out, each that kinks at one of them redrawn
 * as one smooth curve: a
 * cubic spline through its variables whose bending changes continuously (C2), leaving and
 * reaching the variables at its ends the way their links did. Variables where links meet or part
 * keep their corners.
 */
export function smoothPaths({ curves, links }: { curves: Map<number, Curve>; links: Link[] }): Map<number, Curve> {
  const drawn = [...curves.keys()].filter((i) => links[i].from !== links[i].to)
  const ins = (id: string) => drawn.filter((i) => links[i].to === id)
  const outs = (id: string) => drawn.filter((i) => links[i].from === id)
  const middle = (id: string) => ins(id).length === 1 && outs(id).length === 1
  const out = new Map(curves)
  for (const first of drawn) {
    if (middle(links[first].from)) continue
    const chain = [first]
    while (middle(links[chain[chain.length - 1]].to) && chain.length < drawn.length) chain.push(outs(links[chain[chain.length - 1]].to)[0])
    if (chain.length < 2) continue
    // Already smooth through every middle variable (on one circle or egg, say): left as drawn.
    const kink = (i: number) =>
      Math.abs(wrapAngle(curveHeading({ curve: curves.get(chain[i]) as Curve, t: 1 }) - curveHeading({ curve: curves.get(chain[i + 1]) as Curve, t: 0 })))
    if (chain.slice(1).every((_, i) => kink(i) < KINK)) continue
    const points = [curves.get(chain[0])?.p0 as Point, ...chain.map((i) => curves.get(i)?.p1 as Point)]
    const unit = (a: number) => ({ x: Math.cos(a), y: Math.sin(a) })
    const ends = [unit(curveHeading({ curve: curves.get(chain[0]) as Curve, t: 0 })), unit(curveHeading({ curve: curves.get(chain[chain.length - 1]) as Curve, t: 1 }))]
    const slopes = splineSlopes({ points, start: ends[0], end: ends[1] })
    chain.forEach((link, i) => {
      const [p0, p1] = [points[i], points[i + 1]]
      const h = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 3
      out.set(link, bezierThrough({ from: p0, to: p1, ctrl: [{ x: p0.x + slopes[i].x * h, y: p0.y + slopes[i].y * h }, { x: p1.x - slopes[i + 1].x * h, y: p1.y - slopes[i + 1].y * h }] }))
    })
  }
  return out
}

/**
 * Directions at each point of a C2 cubic spline through `points`, by chord length, with unit
 * directions `start` and `end` at its ends: the tridiagonal system each inner point's matching
 * curvature sets, solved by the Thomas algorithm.
 */
function splineSlopes({ points, start, end }: { points: Point[]; start: Point; end: Point }): Point[] {
  const n = points.length - 1
  const h = points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y) || 1)
  const solve = (axis: 'x' | 'y') => {
    const m = new Array(n + 1).fill(0)
    m[0] = start[axis]
    m[n] = end[axis]
    if (n < 2) return m
    // Rows i = 1 .. n-1: h[i]·m[i-1] + 2(h[i-1]+h[i])·m[i] + h[i-1]·m[i+1] = rhs.
    const a: number[] = []
    const b: number[] = []
    const c: number[] = []
    const d: number[] = []
    for (let i = 1; i < n; i++) {
      const q = points
      a.push(h[i])
      b.push(2 * (h[i - 1] + h[i]))
      c.push(h[i - 1])
      d.push(3 * ((h[i - 1] / h[i]) * (q[i + 1][axis] - q[i][axis]) + (h[i] / h[i - 1]) * (q[i][axis] - q[i - 1][axis])))
    }
    d[0] -= a[0] * m[0]
    d[d.length - 1] -= c[c.length - 1] * m[n]
    for (let i = 1; i < d.length; i++) {
      const w = a[i] / b[i - 1]
      b[i] -= w * c[i - 1]
      d[i] -= w * d[i - 1]
    }
    for (let i = d.length - 1; i >= 0; i--) m[i + 1] = (d[i] - (i < d.length - 1 ? c[i] * m[i + 2] : 0)) / b[i]
    return m
  }
  const [xs, ys] = [solve('x'), solve('y')]
  return xs.map((x, i) => ({ x, y: ys[i] }))
}

/** Whether loops tagged `a` and `b` are both in one `group` the diagram declares. */
function together({ loops, a, b }: { loops: NamedLoop[]; a: string | null; b: string | null }): boolean {
  const group = (tag: string | null) => loops.find((l) => l.tag === tag)?.group
  return a !== b && group(a) !== undefined && group(a) === group(b)
}

/** Loops meeting at `id` that make a clover there: three or more, sharing no links. */
function cloverLoops({ id, loops }: { id: string; loops: NamedLoop[] }): NamedLoop[] | null {
  const hubLoops = loops.filter((l) => l.cycle.nodes.includes(id))
  const apart = hubLoops.every((a) => hubLoops.every((b) => a === b || !a.cycle.links.some((i) => b.cycle.links.includes(i))))
  return hubLoops.length >= 3 && apart ? hubLoops : null
}

/** Petal radius a clover at `id` needs so its busiest petal's links stay long enough; 0 if no clover. */
function cloverRadius({ id, loops }: { id: string; loops: NamedLoop[] }): number {
  const hubLoops = cloverLoops({ id, loops })
  if (!hubLoops) return 0
  const span = TAU / hubLoops.length - CLOVER_MARGIN
  return Math.max(...hubLoops.map((l) => (PETAL_LINK * (l.cycle.nodes.length - 1)) / (2 * span)))
}

function search({
  steps,
  links,
  loops,
  radius,
  sprawl,
}: {
  steps: Step[]
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
  sprawl: boolean
}): State | null {
  let beam: State[] = [{ pos: new Map(), curves: new Map(), shapes: [], linkShape: new Map(), spots: new Map(), score: null }]
  for (const step of steps) {
    const next = beam.flatMap((state) => options({ state, step, links, loops }))
    // No way on from here: no drawing from this start.
    if (!next.length) return null
    // Tier 1 decides first, so a drawing whose tier 1 is worse than the BEAM-th best can't make
    // the beam: it keeps its tier-1-only score and skips the costlier tiers.
    const quick = next.map((s) => scoreState({ state: s, links, loops, radius, firstOnly: true, sprawl }))
    const cut = [...quick].sort(compareScores)[Math.min(BEAM, quick.length) - 1]
    next.forEach((s, i) => {
      s.score = compareScores(quick[i], cut) > 0 ? quick[i] : scoreState({ state: s, links, loops, radius, sprawl })
    })
    beam = next
      .map((s, i) => ({ s, i }))
      .sort((x, y) => compareScores(x.s.score as Score, y.s.score as Score) || x.i - y.i)
      .slice(0, BEAM)
      .map(({ s }) => s)
  }
  return beam[0]
}

/**
 * Compares drawings for the final pass: with no difference in tier 1 (crossings and the like),
 * going round beats cutting through, unless going round crowds link ends at a variable or
 * swings so far out that a loop sprawls; then
 * labels, markers and the rest are weighed.
 */
function aroundFirst(a: Score, b: Score): number {
  const first = compareScores({ ...a, tiers: [a.tiers[0]] }, { ...b, tiers: [b.tiers[0]] })
  // Going round only while it stays near: not round so far that a loop sprawls.
  const sprawl = (x: Score) => x.measures.oversize + x.measures.far
  return (
    first ||
    a.measures.tight - b.measures.tight ||
    sprawl(a) - sprawl(b) ||
    a.measures.inward - b.measures.inward ||
    compareScores(a, b)
  )
}

/**
 * The final pass: each chord tries every bow again, with the rest of the drawing fixed, and
 * keeps whichever scores best once bowing toward the middle counts against it. Done last, not
 * during the search, because there a bow outward makes its loop bigger and crowds later steps;
 * a chord places no variables, so here it moves nothing else.
 */
function goRound({
  state,
  links,
  loops,
  radius,
}: {
  state: State
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
}): State {
  let best = state
  best.score = scoreState({ state, links, loops, radius, rounding: true })
  // Again while a pass changes anything: a bow chosen early may only have been best because of
  // a later link's bow, since changed.
  for (let pass = 0; pass < 3; pass++) {
    const before = best
    state.shapes.forEach((shape, index) => {
      if (shape.kind !== 'arc' || !shape.chord) return
      const link = [...best.linkShape].find(([, s]) => s === index)?.[0]
      if (link === undefined) return
      const { from, to } = links[link]
      const a = best.pos.get(from) as Point
      const b = best.pos.get(to) as Point
      // Past a semicircle too, so a chord can swing right round a loop.
      for (const side of [1, -1])
        for (const bulge of [...BULGES, 1.25, 1.5]) {
          const arc = bulgeArc({ a, b, side, bulge })
          const s = clone(best)
          s.shapes[index] = { ...shape, center: arc.center, r: arc.r }
          s.curves.set(link, arcCurve({ center: arc.center, r: arc.r, p0: a, p1: b, dir: arc.dir }))
          for (const id of [from, to])
            s.spots.set(id, (s.spots.get(id) ?? []).map((spot) =>
              spot.shape === index ? { shape: index, angle: deg(angleAbout(s.pos.get(id) as Point, arc.center)) } : spot,
            ))
          s.score = scoreState({ state: s, links, loops, radius, rounding: true })
          if (aroundFirst(s.score, best.score as Score) < 0) best = s
        }
    })
    if (best === before) break
  }
  return best
}

/** Where along the arc between its neighbours a sliding variable may go, as a share of it. */
/** Redraws chord `i` between its variables' new places, keeping its side and how far it bows for its length. */
function keepBow({ before, s, i, links }: { before: State; s: State; i: number; links: Link[] }): void {
  const old = before.curves.get(i) as Curve
  const [a, b] = [old.p0, old.p1]
  const c = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const mid = curvePoint({ curve: old, t: 0.5 })
  const off = { x: mid.x - (a.x + b.x) / 2, y: mid.y - (a.y + b.y) / 2 }
  const side = Math.sign(-(b.y - a.y) * off.x + (b.x - a.x) * off.y) || 1
  setBow({ s, i, links, side, bulge: Math.hypot(off.x, off.y) / c })
}

/** Redraws chord `i` between its variables bowing to `side` by `bulge` times its length. */
function setBow({ s, i, links, side, bulge }: { s: State; i: number; links: Link[]; side: number; bulge: number }): void {
  const [a2, b2] = [s.pos.get(links[i].from) as Point, s.pos.get(links[i].to) as Point]
  const arc = bulgeArc({ a: a2, b: b2, side, bulge })
  const k = s.linkShape.get(i) as number
  s.shapes[k] = { ...(s.shapes[k] as Extract<Shape, { kind: 'arc' }>), center: arc.center, r: arc.r }
  s.curves.set(i, arcCurve({ center: arc.center, r: arc.r, p0: a2, p1: b2, dir: arc.dir }))
  for (const end of [links[i].from, links[i].to])
    s.spots.set(end, (s.spots.get(end) ?? []).map((spot) =>
      spot.shape === k ? { shape: k, angle: deg(angleAbout(s.pos.get(end) as Point, arc.center)) } : spot,
    ))
}

/** `v` turned by `turn` about `from`, then moved to `to`: every point in it, and any arc's start angle. */
function moved<T>(v: T, m: { from: Point; to: Point; turn: number }): T {
  if (Array.isArray(v)) return v.map((x) => moved(x, m)) as T
  if (!v || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  if (typeof o.x === 'number' && typeof o.y === 'number') {
    const [dx, dy] = [o.x - m.from.x, o.y - m.from.y]
    const [c, s] = [Math.cos(m.turn), Math.sin(m.turn)]
    return { ...o, x: m.to.x + dx * c - dy * s, y: m.to.y + dx * s + dy * c } as T
  }
  return Object.fromEntries(
    Object.entries(o).map(([k, x]) => [k, k === 'start' && typeof x === 'number' ? x + m.turn : moved(x, m)]),
  ) as T
}

/**
 * A last pass, all else being equal, for smaller loops: each loop's arc between two variables
 * placed before it tries bowing less, its own variables moving along and whatever hangs off only
 * them moving with them. The smallest bow that leaves the first two tiers no worse is kept.
 */
function shrink({
  state,
  links,
  loops,
  radius,
}: {
  state: State
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
}): State {
  let best = state
  const firstTwo = (x: Score) => ({ ...x, tiers: x.tiers.slice(0, 2) })
  if (!best.score) best.score = scoreState({ state: best, links, loops, radius, rounding: true })
  for (let pass = 0; pass < 3; pass++) {
    const before = best
    best.shapes.forEach((shape, k) => {
      if (shape.kind !== 'arc' || shape.chord) return
      const on = [...best.linkShape].filter(([, sh]) => sh === k).map(([i]) => i)
      const first = on.find((i) => !on.some((j) => links[j].to === links[i].from))
      if (first === undefined) return
      const chain = [first]
      while (chain.length < on.length) {
        const next = on.find((j) => links[j].from === links[chain[chain.length - 1]].to)
        if (next === undefined) return
        chain.push(next)
      }
      const ids = [links[first].from, ...chain.map((i) => links[i].to)]
      const [a, b, inner] = [ids[0], ids[ids.length - 1], ids.slice(1, -1)]
      if (!inner.length || a === b) return
      const isChord = (i: number) => {
        const sh = best.shapes[best.linkShape.get(i) ?? -1]
        return sh?.kind === 'arc' && sh.chord === true
      }
      // Whatever hangs off each of the arc's own variables, reached other than by chords.
      const owner = new Map<string, string>(inner.map((id) => [id, id]))
      for (const id of inner) {
        const todo = [id]
        while (todo.length) {
          const v = todo.pop() as string
          for (const i of best.curves.keys()) {
            if (chain.includes(i) || isChord(i) || (links[i].from !== v && links[i].to !== v)) continue
            const w = links[i].from === v ? links[i].to : links[i].from
            if (owner.get(w) === id) continue
            if (w === a || w === b || owner.has(w)) return
            owner.set(w, id)
            todo.push(w)
          }
        }
      }
      const [pa, pb] = [best.pos.get(a) as Point, best.pos.get(b) as Point]
      const c = Math.hypot(pb.x - pa.x, pb.y - pa.y) || 1
      const m = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 }
      const curve = best.curves.get(chain[0]) as Curve
      if (!curve.center || curve.ctrl) return
      const total = chain.reduce((sum, i) => sum + (best.curves.get(i) as Curve).sweep, 0)
      const top = at(curve.center, curve.r, angleAbout(pa, curve.center) + total / 2)
      const side = Math.sign(-(pb.y - pa.y) * (top.x - m.x) + (pb.x - pa.x) * (top.y - m.y)) || 1
      const now = Math.hypot(top.x - m.x, top.y - m.y) / c
      for (const bulge of [...BULGES, 1.25, 1.5, 2].filter((x) => x < now - 0.02)) {
        const arc = bulgeArc({ a: pa, b: pb, side, bulge })
        if ((arc.r * arc.sweep) / (inner.length + 1) < LINK * 0.6) continue
        const start = angleAbout(pa, arc.center)
        const n = inner.length + 1
        // Where along the arc its own variables sit: evenly, or slid toward either end.
        const spacings = [[...inner.keys()].map((i) => (i + 1) / n), ...[-0.5, -0.25, 0.25, 0.5].map((lean) => [...inner.keys()].map((i) => (i + 1 + lean) / n))]
        const built = spacings.map((shares) => {
        const s = clone(best)
        // Each of the arc's variables, and what hangs off it, turns with the arc's heading there.
        const moves = new Map<string, { from: Point; to: Point; turn: number }>()
        inner.forEach((id, i) => {
          const to = at(arc.center, arc.r, start + arc.dir * arc.sweep * shares[i])
          const from = best.pos.get(id) as Point
          moves.set(id, { from, to, turn: angleAbout(to, arc.center) - angleAbout(from, curve.center as Point) })
        })
        for (const [w, id] of owner) s.pos.set(w, moved(best.pos.get(w) as Point, moves.get(id) as { from: Point; to: Point; turn: number }))
        const shifted = new Set<number>()
        const bent: number[] = []
        for (const i of best.curves.keys()) {
          if (chain.includes(i)) continue
          const [f, t] = [owner.get(links[i].from), owner.get(links[i].to)]
          if (f && f === t) {
            const move = moves.get(f) as { from: Point; to: Point; turn: number }
            s.curves.set(i, moved(best.curves.get(i) as Curve, move))
            const sh = best.linkShape.get(i)
            if (sh !== undefined && sh !== k && !shifted.has(sh)) {
              shifted.add(sh)
              s.shapes[sh] = moved(best.shapes[sh], move)
              for (const [w, id] of owner)
                if (id === f)
                  s.spots.set(w, (s.spots.get(w) ?? []).map((spot) =>
                    spot.shape === sh && spot.angle !== null ? { ...spot, angle: deg((spot.angle * Math.PI) / 180 + move.turn) } : spot,
                  ))
            }
          } else if (f || t) {
            keepBow({ before: best, s, i, links })
            bent.push(i)
          }
        }
        for (const id of ids) s.spots.set(id, (s.spots.get(id) ?? []).filter((spot) => spot.shape !== k))
        s.shapes[k] = { ...shape, center: arc.center, r: arc.r }
        chainOnCircle({ state: s, ids, chain, center: arc.center, r: arc.r, dir: arc.dir, shape: k })
        s.score = scoreState({ state: s, links, loops, radius, rounding: true })
        return { s, bent }
        })
        const { s, bent } = built.reduce((x, y) => (compareScores(y.s.score as Score, x.s.score as Score) < 0 ? y : x))
        // The arc's last link may leave the circle and bow on its own, to arrive at a clear angle.
        const last = chain[chain.length - 1]
        for (const side of [1, -1])
          for (const bow of BULGES) {
            const t = clone(s)
            const own = t.shapes.push({ kind: 'arc', center: arc.center, r: arc.r, loop: shape.loop, chord: true }) - 1
            t.linkShape.set(last, own)
            t.spots.set(b, (t.spots.get(b) ?? []).map((spot) => (spot.shape === k ? { shape: own, angle: spot.angle } : spot)))
            setBow({ s: t, i: last, links, side, bulge: bow })
            t.score = scoreState({ state: t, links, loops, radius, rounding: true })
            if (compareScores(t.score, s.score as Score) < 0) Object.assign(s, t)
          }
        // A chord whose variable moved may now do better bowing another way.
        for (const i of bent)
          for (const side of [1, -1])
            for (const bow of BULGES) {
              const t = clone(s)
              setBow({ s: t, i, links, side, bulge: bow })
              t.score = scoreState({ state: t, links, loops, radius, rounding: true })
              if (compareScores(t.score, s.score as Score) < 0) Object.assign(s, t)
            }
        if (compareScores(firstTwo(s.score as Score), firstTwo(best.score as Score)) <= 0) {
          best = s
          break
        }
      }
    })
    if (best === before) break
  }
  return best
}

const SLIDES = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]

/**
 * A last pass: a variable on one circle, between a neighbour on each side, with its other links
 * free chords, slides along that circle. Its circle's links follow; its chords keep their bow.
 * A loop can come in a long way when one variable moves along another loop's circle.
 */
function slide({
  state,
  links,
  loops,
  radius,
}: {
  state: State
  links: Link[]
  loops: NamedLoop[]
  radius: Radius
}): State {
  let best = state
  const scored = (s: State) => {
    s.score = scoreState({ state: s, links, loops, radius, rounding: true })
    return s
  }
  if (!best.score) scored(best)
  for (let pass = 0; pass < 2; pass++) {
    const before = best
    for (const id of best.pos.keys()) {
      const own = [...best.curves.keys()].filter((i) => links[i].from === id || links[i].to === id)
      const shapeOf = (i: number) => best.shapes[best.linkShape.get(i) ?? -1]
      const isChord = (i: number) => {
        const sh = shapeOf(i)
        return sh?.kind === 'arc' && sh.chord === true && best.curves.get(i)?.center !== null
      }
      const onCircle = own.filter((i) => !isChord(i))
      if (onCircle.length !== 2) continue
      const [into, out] = [onCircle.find((i) => links[i].to === id), onCircle.find((i) => links[i].from === id)]
      if (into === undefined || out === undefined || best.linkShape.get(into) !== best.linkShape.get(out)) continue
      const index = best.linkShape.get(into) as number
      const [c0, c1] = [best.curves.get(into) as Curve, best.curves.get(out) as Curve]
      if (!c0.center || !c1.center || c0.ctrl || c1.ctrl) continue
      const { center, r } = c0
      const dir = Math.sign(c0.sweep) || 1
      const [u, w] = [best.pos.get(links[into].from) as Point, best.pos.get(links[out].to) as Point]
      const au = angleAbout(u, center)
      const travel = ((((angleAbout(w, center) - au) * dir) % TAU) + TAU) % TAU
      for (const share of SLIDES) {
        const p = at(center, r, au + dir * travel * share)
        const s = clone(best)
        s.pos.set(id, p)
        s.curves.set(into, arcCurve({ center, r, p0: u, p1: p, dir }))
        s.curves.set(out, arcCurve({ center, r, p0: p, p1: w, dir }))
        s.spots.set(id, (s.spots.get(id) ?? []).map((spot) => (spot.shape === index ? { shape: index, angle: deg(angleAbout(p, center)) } : spot)))
        // Each chord keeps its side and how far it bows for its length.
        for (const i of own.filter(isChord)) keepBow({ before: best, s, i, links })
        if (compareScores(scored(s).score as Score, best.score as Score) < 0) best = s
      }
    }
    if (best === before) break
  }
  return best
}

const TAGS = { seed: 'S', touch: 'T', arc: 'E', line: 'L', teardrop: 'D' } as const

/** A shape's short name in guides and plan dumps: S seed, T touching, E ear arc, D teardrop, L line. */
export function shapeName({ shapes, index }: { shapes: Shape[]; index: number }): string {
  return index < 0 ? '-' : `${TAGS[shapes[index].kind]}${index}`
}

const round = (v: number) => Math.round(v)

/**
 * The layout as text: each shape with its loop, geometry, links and the variables on it with
 * their angles (degrees about the shape's center, 0 = east, clockwise on screen).
 */
export function planText({
  layout,
  links,
  code,
}: {
  layout: V2Layout
  links: Link[]
  code: (id: string) => string
}): string {
  const lines = layout.shapes.map((shape, index) => {
    const name = shapeName({ shapes: layout.shapes, index })
    const geometry =
      shape.kind === 'teardrop'
        ? `hub ${code(shape.hub)} body (${round(shape.body.center.x)},${round(shape.body.center.y)}) r ${round(shape.body.r)}`
        : shape.kind === 'line'
          ? 'straight'
          : `center (${round(shape.center.x)},${round(shape.center.y)}) r ${round(shape.r)}`
    const on = [...layout.linkShape].filter(([, s]) => s === index).map(([i]) => `${code(links[i].from)}→${code(links[i].to)}`)
    const vars = [...new Set([...layout.spots]
      .flatMap(([id, spots]) => spots.filter((s) => s.shape === index).map((s) => `${code(id)}${s.angle === null ? '' : `@${s.angle}°`}`)))]
    return `${name.padEnd(4)} ${shape.kind.padEnd(8)} ${(shape.loop ?? '-').padEnd(4)} ${geometry}  links ${on.join(' ')}  vars ${vars.join(' ')}`
  })
  const where = [...layout.positions].map(([id, p]) => `${code(id)} (${round(p.x)},${round(p.y)})`)
  return [...lines, `positions ${where.join(' ')}`].join('\n')
}
