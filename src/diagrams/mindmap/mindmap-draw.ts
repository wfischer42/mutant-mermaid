import {
  type Arc,
  arc,
  arrowHead,
  blob,
  boxExit,
  type Point,
  ribbon,
  roundedRect,
  sampleCubic,
  taper,
} from '../../core/geometry.ts'
import { hitAreas, target, treeIds } from '../../core/hooks.ts'
import { h } from '../../core/svg.ts'
import type { Context, Drawing } from '../../core/types.ts'
import { corner, OUTLINE, WEIGHT } from '../../theme/index.ts'
import { Bounds } from './canvas.ts'
import { label, notedLabel } from './label.ts'
import type { CrossLink, MindmapModel } from './mindmap.ts'
import { layoutOf, styleOf } from './mindmap.ts'
import {
  at,
  type Item,
  inPoint,
  layoutMindmap,
  type MindLayoutResult,
  outPoint,
} from './mindmap-layout.ts'
import { rootCard, STYLED } from './mindmap-styles.ts'
import { walk } from './tidy.ts'

/** Width of the branch line under a node at each depth. */
const LINE = [0, 6, 2.8, 2, 1.6]

function rootOut({ root, side }: { root: Item; side: 1 | -1 }): Point {
  return { x: side * Math.max(0, root.w / 2 - Math.min(root.h / 2, root.w / 4)), y: 0 }
}

/**
 * A branch from the parent to this node as one filled shape: a curve that tapers from the
 * parent's thickness to this node's, then runs straight under the label (except for pills).
 */
function branchPath({
  item,
  root,
  jitter,
}: {
  item: Item
  root: Item
  jitter: () => number
}): string {
  const parent = item.parent ?? root
  const top = item.depth === 1
  const from = top ? rootOut({ root, side: item.side }) : outPoint(parent)
  const begin = { x: parent.depth === 1 ? from.x - item.side * 6 : from.x, y: from.y }
  const arrive = inPoint(item)
  const end = top ? { x: arrive.x + item.side * 6, y: arrive.y } : arrive
  const dx = end.x - begin.x
  const curve = sampleCubic({
    curve: {
      from: begin,
      c1: { x: begin.x + dx * (top ? 0.62 : 0.5) + jitter(), y: begin.y + jitter() },
      c2: { x: end.x - dx * 0.5 + jitter(), y: end.y + jitter() },
      to: end,
    },
    steps: 28,
  })
  const startWidth = top ? 18 : at({ list: LINE, index: parent.depth }) - 0.4
  const endWidth = top ? 7 : at({ list: LINE, index: item.depth })
  const widths = taper({ start: startWidth, end: endWidth, steps: curve.length - 1 })
  if (top) return ribbon({ points: curve, widths })
  const out = outPoint(item)
  const count = Math.max(2, Math.round(Math.abs(out.x - end.x) / 12))
  const under = Array.from({ length: count }, (_, i) => ({
    x: end.x + ((out.x - end.x) * (i + 1)) / count,
    y: end.y,
  }))
  return ribbon({ points: [...curve, ...under], widths: [...widths, ...under.map(() => endWidth)] })
}

function drawLabel({ item, ctx }: { item: Item; ctx: Context }): string {
  const { tokens, text: kit } = ctx
  const font = {
    kit,
    size: item.fontSize,
    weight: item.weight,
    lines: item.lines,
    note: item.note,
    noteFill: item.depth === 0 ? tokens.bg : tokens.muted,
  }
  if (item.depth <= 1)
    return notedLabel({
      ...font,
      x: item.x + item.w / 2,
      y: item.y + item.h / 2,
      fill: item.depth === 0 ? tokens.bg : tokens.fg,
    })
  return notedLabel({
    ...font,
    x: item.side === 1 ? item.x + 4 : item.x + item.w - 4,
    y: item.y + item.h / 2 - 2,
    fill: tokens.fg,
    anchor: item.side === 1 ? 'start' : 'end',
  })
}

function inside({ p, box }: { p: Point; box: Item }): boolean {
  const inX = p.x > box.x - 4 && p.x < box.x + box.w + 4
  return inX && p.y > box.y - 4 && p.y < box.y + box.h + 4
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function overlaps({ a, b }: { a: Rect; b: Rect }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** How many points along a candidate arc land on a node, so links can route around labels. */
function crowding({
  candidate,
  from,
  to,
  boxes,
}: {
  candidate: Arc
  from: Point
  to: Point
  boxes: Item[]
}): number {
  let hits = 0
  for (let i = 1; i < 20; i++) {
    const t = i / 20
    const u = 1 - t
    const p = {
      x: u * u * from.x + 2 * u * t * candidate.control.x + t * t * to.x,
      y: u * u * from.y + 2 * u * t * candidate.control.y + t * t * to.y,
    }
    if (boxes.some((box) => inside({ p, box }))) hits++
  }
  return hits
}

interface Ends {
  from: Point
  to: Point
  /** What this way of attaching costs before its route is judged. */
  cost: number
}

/** Attaching where a branch already arrives costs more than an outer, upper or lower edge. */
const AT_BRANCH = 6
/** The cost of a label moved up or down off its line to clear something. */
const NUDGED = 4

/**
 * The ways a link can attach: facing each other, on both nodes' upper or lower edges, or on their
 * outer edges when both sit on the same side of the topic.
 */
function attachments({ a, b }: { a: Item; b: Item }): Ends[] {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }
  const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
  const facing = {
    from: boxExit({ center: ca, w: a.w, h: a.h, toward: cb, pad: 6 }),
    to: boxExit({ center: cb, w: b.w, h: b.h, toward: ca, pad: 8 }),
    cost: AT_BRANCH,
  }
  const above = {
    from: { x: ca.x, y: a.y - 6 },
    to: { x: cb.x, y: b.y - 8 },
    cost: 0,
  }
  const below = {
    from: { x: ca.x, y: a.y + a.h + 6 },
    to: { x: cb.x, y: b.y + b.h + 8 },
    cost: 0,
  }
  if (a.side !== b.side || a.depth === 0 || b.depth === 0) return [above, below, facing]
  const outer = (item: Item, pad: number): Point => ({
    x: item.side === 1 ? item.x + item.w + pad : item.x - pad,
    y: item.y + item.h / 2,
  })
  return [{ from: outer(a, 6), to: outer(b, 8), cost: 0 }, above, below, facing]
}

const BULGES = [0.22, -0.22, 0.35, -0.35, 0.5, -0.5, 0.12, -0.12, 0.8, -0.8, 1.1, -1.1]

interface Route {
  chosen: Arc
  from: Point
  to: Point
  /** The middle of the label, when the link has one. */
  spot: Point | null
}

/**
 * The way to attach and the bow that cross the fewest nodes and keep the label clear of all of
 * them, preferring short, gentle curves.
 */
function chooseRoute({
  a,
  b,
  boxes,
  tag,
  taken,
}: {
  a: Item
  b: Item
  boxes: Item[]
  tag: Tag | null
  taken: Rect[]
}): Route {
  const judged = (spot: Point) => {
    const box = tag && { ...tag.box, x: tag.box.x + spot.x, y: tag.box.y + spot.y }
    const hit = box && [...boxes, ...taken].some((other) => overlaps({ a: box, b: other }))
    return { spot, cost: hit ? 25 : 0 }
  }
  const scored = attachments({ a, b }).flatMap(({ from, to, cost }) =>
    BULGES.map((bulge) => {
      const chosen = arc({ from, to, bulge })
      const hits = crowding({ candidate: chosen, from, to, boxes })
      const ideal = tag && tagSpot({ chosen, from, to, tag })
      const step = tag ? tag.box.h + 3 : 0
      const spots = ideal
        ? [0, step, -step].map((dy) => judged({ x: ideal.x, y: ideal.y + dy }))
        : []
      const label = spots.find((s) => !s.cost) ?? spots[0]
      const nudged = label && label !== spots[0] ? NUDGED : 0
      const span = Math.hypot(to.x - from.x, to.y - from.y) * (1 + Math.abs(bulge))
      const bow = Math.abs(bulge) * 4 + span / 60
      const score = hits * 10 + (label?.cost ?? 0) + nudged + cost + bow
      return { route: { chosen, from, to, spot: label?.spot ?? null }, score }
    }),
  )
  return scored.reduce((best, next) => (next.score < best.score ? next : best)).route
}

function drawRoot({ root, ctx }: { root: Item; ctx: Context }): string {
  const { tokens, rng } = ctx
  const sketch = tokens.look === 'sketch'
  if (sketch)
    return blob({
      cx: 0,
      cy: 0,
      rx: root.w / 2 + 6,
      ry: root.h / 2 + 4,
      rng: rng.fork('root'),
      wobble: 0.05,
      count: 10,
    })
  const r = corner({ tokens, r: Math.min(root.h / 2, 26) })
  return roundedRect({ x: root.x, y: root.y, w: root.w, h: root.h, r })
}

interface Tag {
  lines: string[]
  box: Rect
}

const TAG_FONT = { size: 12.5, weight: WEIGHT.body }

/** A cross-link's label, wrapped, in a box centred on 0, 0. */
function measureTag({ link, ctx }: { link: CrossLink; ctx: Context }): Tag | null {
  if (!link.label) return null
  const kit = ctx.text
  const lines = kit.wrap(link.label, { ...TAG_FONT, max: 150 })
  const w = Math.max(...lines.map((l) => kit.width(l, TAG_FONT))) + 16
  const hh = lines.length * kit.lineHeight(TAG_FONT) + 7
  return { lines, box: { x: -w / 2, y: -hh / 2, w, h: hh } }
}

function linkLabel({ tag, mid, ctx }: { tag: Tag; mid: Point; ctx: Context }): string[] {
  const { tokens, text: kit } = ctx
  const box = { ...tag.box, x: tag.box.x + mid.x, y: tag.box.y + mid.y }
  return [
    h('path', {
      d: roundedRect({ ...box, r: corner({ tokens, r: Math.min(box.h / 2, 10) }) }),
      fill: tokens.bg,
      stroke: tokens.border,
      'stroke-width': OUTLINE.thin,
    }),
    label({ kit, ...mid, lines: tag.lines, ...TAG_FONT, fill: tokens.muted }),
  ]
}

/**
 * Where a link's label sits: on its middle, or on a link too short to show on both sides of it,
 * just outside the bow.
 */
function tagSpot({ chosen, from, to, tag }: { chosen: Arc; from: Point; to: Point; tag: Tag }): Point {
  const { mid } = chosen
  const chord = { x: to.x - from.x, y: to.y - from.y }
  const length = Math.hypot(chord.x, chord.y) || 1
  const along = Math.abs(chord.x / length) * tag.box.w + Math.abs(chord.y / length) * tag.box.h
  if (length > along + 48) return mid
  const out = { x: mid.x - (from.x + to.x) / 2, y: mid.y - (from.y + to.y) / 2 }
  const bow = Math.hypot(out.x, out.y) || 1
  const reach = (Math.abs(out.x / bow) * tag.box.w + Math.abs(out.y / bow) * tag.box.h) / 2 + 5
  return { x: mid.x + (out.x / bow) * reach, y: mid.y + (out.y / bow) * reach }
}

/** A dashed, gently curved cross-link that bows away from the centre, with an arrowhead. */
function drawLink({
  link,
  id,
  placed,
  ctx,
  bounds,
  taken,
}: {
  link: CrossLink
  id: string
  placed: MindLayoutResult
  ctx: Context
  bounds: Bounds
  /** Where earlier links' labels sit; this one's is added. */
  taken: Rect[]
}): string {
  const a = placed.items.get(link.from)
  const b = placed.items.get(link.to)
  if (!a || !b || a === b) return ''
  const ink = ctx.tokens.muted
  const tag = measureTag({ link, ctx })
  const boxes = [...placed.items.values()]
  const { chosen, from, to, spot } = chooseRoute({ a, b, boxes, tag, taken })
  bounds.add({ x: chosen.mid.x - 4, y: chosen.mid.y - 4, w: 8, h: 8 })
  if (tag && spot) {
    const box = { ...tag.box, x: tag.box.x + spot.x, y: tag.box.y + spot.y }
    bounds.add(box)
    taken.push(box)
  }
  const back = Math.atan2(from.y - chosen.control.y, from.x - chosen.control.x)
  return h(
    'g',
    { ...target({ id, kind: 'link', tint: ink }), class: 'mm-link' },
    h('path', {
      d: chosen.d,
      fill: 'none',
      stroke: ink,
      'stroke-width': 1.6,
      'stroke-dasharray': '5 5',
      'stroke-linecap': 'round',
    }),
    h('path', { d: arrowHead({ tip: to, angle: chosen.endAngle, size: 10 }), fill: ink }),
    link.both && h('path', { d: arrowHead({ tip: from, angle: back, size: 10 }), fill: ink }),
    ...(tag && spot ? linkLabel({ tag, mid: spot, ctx }) : []),
  )
}

export function renderMindmap(model: MindmapModel, ctx: Context): Drawing {
  const { tokens, text: kit, rng } = ctx
  const sketch = tokens.look === 'sketch'
  const layout = model.layout ?? layoutOf(ctx.options.layout) ?? 'balanced'
  const style = model.style ?? styleOf(ctx.options.style) ?? 'cards'
  const placed = layoutMindmap({ root: model.root, layout, style, kit, tokens })
  const { root, tops } = placed
  const everything = tops.flatMap((top) => walk(top))
  const bounds = new Bounds()
  for (const item of [root, ...everything]) bounds.add(item)
  const ids = treeIds(model.root)
  const taken: Rect[] = []
  const links = model.links.map((link) =>
    drawLink({
      link,
      id: `${ids.get(link.from) ?? ''}->${ids.get(link.to) ?? ''}`,
      placed,
      ctx,
      bounds,
      taken,
    }),
  )
  const hits = hitAreas(
    [root, ...everything].map((item) => ({
      id: ids.get(item === root ? model.root : item.node) ?? '',
      kind: 'node',
      tint: item.swatch.stroke,
      box: item,
    })),
  )
  const rootShape = h('path', {
    d: drawRoot({ root, ctx }),
    fill: root.node.color ? root.swatch.strong : tokens.fg,
    filter: 'url(#mm-shadow)',
  })
  if (style !== 'organic') {
    const parts = STYLED[style]({ root, everything, ctx })
    const body = [
      h('g', { class: 'mm-branches' }, ...parts.branches),
      h('g', { class: 'mm-nodes' }, ...parts.nodes),
      h('g', { class: 'mm-root' }, rootCard({ root, ctx })),
      h('g', { class: 'mm-labels' }, ...parts.labels),
      ...links,
      hits,
    ].join('')
    return bounds.drawing({ body, margin: 32, title: model.root.label })
  }
  const jitter = () => (sketch ? rng.normal() * 2.2 : 0)
  const ribbons = [...everything]
    .sort((p, q) => q.depth - p.depth)
    .map((item) => h('path', { d: branchPath({ item, root, jitter }), fill: item.swatch.stroke }))
  const pills = tops.map((item) =>
    h('path', {
      d: roundedRect({
        x: item.x,
        y: item.y,
        w: item.w,
        h: item.h,
        r: corner({ tokens, r: Math.min(item.h / 2, 16) }),
      }),
      fill: tokens.surface,
      stroke: item.swatch.stroke,
      'stroke-width': OUTLINE.thin,
    }),
  )
  const body = [
    h('g', { class: 'mm-branches' }, ...ribbons),
    h('g', { class: 'mm-pills', filter: 'url(#mm-shadow)' }, ...pills),
    rootShape,
    h(
      'g',
      { class: 'mm-labels' },
      ...[root, ...everything].map((item) => drawLabel({ item, ctx })),
    ),
    ...links,
    hits,
  ].join('')
  return bounds.drawing({ body, margin: 32, title: model.root.label })
}
