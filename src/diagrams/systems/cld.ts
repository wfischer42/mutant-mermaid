import { arrowHead } from '../../core/geometry.ts'
import { target } from '../../core/hooks.ts'
import { span } from '../../core/profile.ts'
import { g, h, n, text } from '../../core/svg.ts'
import { balance } from '../../core/text.ts'
import type { Diagnostic } from '../../core/parse.ts'
import type { Context, Drawing } from '../../core/types.ts'
import { toned } from '../../theme/index.ts'
import { tangles } from './cld-check.ts'
import { legibility } from './cld-legibility.ts'
import { formatScore, scoreDrawing } from './cld-score.ts'
import { layoutV2, planText, shapeName, type V2Layout } from './cld-v2.ts'
import { buildEdges, type Edge, type LoopView } from './cld-edges.ts'
import { dotBox, type LayoutNode, layoutCld, type Ring } from './cld-layout.ts'
import { crowding, type Obstacles, placeLabels, placeMarkers, placeSigns } from './cld-spots.ts'
import { chooseLoops, findCycles } from './cycles.ts'
import { curveHeading, curvePath, curvePoint } from './link-arc.ts'
import { drawDelay, drawLoopMark, drawSign, loopSwatch } from './marks.ts'
import { type Link, linkIds, type NamedLoop, type SystemsModel } from './model.ts'
import { drawTrend, type Trend } from './trend.ts'
import { type Box, bounds, boxAt, centroid, inflate, signedArea } from './vec.ts'

const LABEL = 14.5
const PAD_X = 10
const PAD_Y = 5
const WRAP = 132
const DOT = 12
const WEIGHT = 500

/**
 * The loops a causal loop diagram labels, with diagnostics about declared ones. Links without a
 * polarity count as +.
 */
export function analyse(model: SystemsModel) {
  const links = model.links.map((l) => ({ ...l, polarity: l.polarity === '?' ? '+' : l.polarity }))
  const cycles = findCycles({ nodes: model.variables, links })
  const { loops, diagnostics } = chooseLoops({ cycles, links, decls: model.loops })
  return { links, cycles, loops, diagnostics: [...diagnostics, ...crowded({ model, loops }), ...grouped({ model, loops })] }
}

/** Marks each loop with the `group` naming it (by name or tag); warns about names that match none. */
function grouped({ model, loops }: { model: SystemsModel; loops: NamedLoop[] }): Diagnostic[] {
  return model.groups.flatMap((group) =>
    group.loops.flatMap((name) => {
      const loop = loops.find((l) => l.name === name || l.tag === name)
      if (loop) {
        loop.group = group.name
        return []
      }
      return [{ line: group.line, severity: 'warning' as const, message: `Group "${group.name}" names "${name}", which is no loop's name or tag.` }]
    }),
  )
}

/**
 * Most loops one diagram holds before it reads as a tangle; past this, split the story. Set from a
 * sweep of generated diagrams: up to 4 loops nearly all draw cleanly, 5–6 depend on how the loops
 * share variables, and from 7 almost none do.
 */
const MAX_LOOPS = 6
/** Most loops through one variable: more, and its links pile up round its dot. */
const MAX_THROUGH = 4
/** From the same sweep: past 12 variables or 15 links, fewer than one diagram in five drew cleanly. */
const MAX_VARIABLES = 12
const MAX_LINKS = 15

/** A warning when the diagram holds more than a reader can follow, saying how to split it. */
function crowded({ model, loops }: { model: SystemsModel; loops: NamedLoop[] }): Diagnostic[] {
  const through = (id: string) => loops.filter((l) => l.cycle.nodes.includes(id)).length
  const hub = [...model.variables].sort((a, b) => through(b) - through(a))[0]
  const problems = [
    loops.length > MAX_LOOPS && `${loops.length} loops (keep to ${MAX_LOOPS} or fewer)`,
    hub && through(hub) > MAX_THROUGH && `${through(hub)} loops through "${hub}" (keep to ${MAX_THROUGH})`,
    model.variables.length > MAX_VARIABLES &&
      `${model.variables.length} variables (keep to ${MAX_VARIABLES})`,
    model.links.length > MAX_LINKS && `${model.links.length} links (keep to ${MAX_LINKS})`,
  ].filter(Boolean)
  if (!problems.length) return []
  return [
    {
      line: 1,
      severity: 'warning',
      message: `This diagram has ${problems.join(', ')}, so it will be hard to read. Split it into several diagrams, one per story, with a few loops each; repeat a shared variable in each diagram it belongs to.`,
    },
  ]
}

function labelLines({ label, ctx }: { label: string; ctx: Context }): string[] {
  return balance({ kit: ctx.text, text: label, style: { size: LABEL, weight: WEIGHT }, max: WRAP })
}

function textWidth({ label, ctx }: { label: string; ctx: Context }): number {
  const lines = labelLines({ label, ctx })
  return Math.max(...lines.map((line) => ctx.text.width(line, { size: LABEL, weight: WEIGHT })))
}

/** A dot that holds its variable's trend sketch. */
const TREND_DOT = 19

/** Each variable's room: its label, and a dot big enough for its trend when it has one. */
function measure({ model, ctx }: { model: SystemsModel; ctx: Context }): LayoutNode[] {
  const kit = ctx.text
  return model.variables.map((id) => {
    const lines = labelLines({ label: model.labels[id] ?? id, ctx })
    const label = {
      w: textWidth({ label: model.labels[id] ?? id, ctx }),
      h: lines.length * kit.lineHeight({ size: LABEL }),
    }
    const r = model.trends[id] ? TREND_DOT : DOT
    return { id, w: label.w + PAD_X * 2, h: label.h + PAD_Y * 2, x: 0, y: 0, r, label }
  })
}

/** Each loop's look: its kind's color, its middle and turn, and its trend. */
function loopViews({
  rings,
  loops,
  nodes,
  links,
  trends,
  ctx,
}: {
  rings: Ring[]
  loops: NamedLoop[]
  nodes: Map<string, LayoutNode>
  links: Link[]
  trends: Record<string, Trend>
  ctx: Context
}): LoopView[] {
  const rank = (ring: Ring) => loops.indexOf(ring.loop)
  const byImportance = [...rings].sort((left, right) => rank(left) - rank(right))
  return byImportance.map((ring) => {
    const points = ring.members.flatMap((id) => nodes.get(id) ?? [])
    return {
      ring,
      loop: ring.loop,
      swatch: loopSwatch({ tokens: ctx.tokens, kind: ring.loop.kind }),
      center: centroid(points),
      clockwise: signedArea(points) >= 0,
      trend: trends[ring.loop.tag] ?? loopTrend({ loop: ring.loop, links }),
    }
  })
}

/** What a loop does on its own: a reinforcing loop grows, a balancing one settles, or swings when delayed. */
export function loopTrend({ loop, links }: { loop: NamedLoop; links: Link[] }): Trend {
  if (loop.kind === 'R') return 'grow'
  return loop.cycle.links.some((i) => links[i]?.delay) ? 'oscillate' : 'approach'
}

/**
 * Pale dot fills for variable kinds, each hue far from those before it, so the first five or six
 * kinds stay apart. The loops' colors are near neutral, so kinds have the whole wheel.
 */
const KIND_HUES = [150, 300, 85, 210, 15, 260]

function kindFills({ model, ctx }: { model: SystemsModel; ctx: Context }): Map<string, string> {
  const fills = new Map<string, string>()
  model.kinds.forEach((kind, i) => {
    const { soft: fill } = toned({ tokens: ctx.tokens, hue: KIND_HUES[i % KIND_HUES.length] })
    fills.set(kind.name, fill)
    for (const id of kind.members) fills.set(`var:${id}`, fill)
  })
  return fills
}

const KEY_DOT = 7
/** Pointing at a loop's marker fades every link not on that loop. */
function loopHoverCss(views: LoopView[]): string {
  return views
    .map(({ loop: { tag } }) => {
      const t = JSON.stringify(tag)
      return `svg:has([data-mm-kind=loop][data-mm-id=${t}]:hover) [data-mm-loops]:not([data-mm-loops~=${t}]){opacity:.15}`
    })
    .join('') + '[data-mm-loops]{transition:opacity .15s}'
}
const KEY_SIZE = 13
const KEY_ROW = 24

/** The legend's rows of kinds, each a filled dot and its name, wrapped to `width`. */
function legendRows({ model, width, ctx }: { model: SystemsModel; width: number; ctx: Context }) {
  const rows: { name: string; x: number }[][] = [[]]
  let x = 0
  for (const kind of model.kinds) {
    const w = KEY_DOT * 2 + 8 + ctx.text.width(kind.name, { size: KEY_SIZE, weight: WEIGHT }) + 22
    if (x && x + w > width) {
      rows.push([])
      x = 0
    }
    rows[rows.length - 1].push({ name: kind.name, x })
    x += w
  }
  return model.kinds.length ? rows : []
}

function drawLegend({
  rows,
  fills,
  x,
  y,
  ctx,
}: {
  rows: { name: string; x: number }[][]
  fills: Map<string, string>
  x: number
  y: number
  ctx: Context
}): string {
  const { tokens, text: kit } = ctx
  const items = rows.flatMap((row, r) =>
    row.map((item) => {
      const cy = y + r * KEY_ROW + KEY_ROW / 2
      return (
        h('circle', {
          cx: n(x + item.x + KEY_DOT),
          cy: n(cy),
          r: KEY_DOT,
          fill: fills.get(item.name) ?? tokens.surface,
          stroke: tokens.fg,
          'stroke-width': 1.25,
        }) +
        text({
          x: x + item.x + KEY_DOT * 2 + 8,
          y: cy,
          anchor: 'start',
          lines: [item.name],
          size: KEY_SIZE,
          weight: WEIGHT,
          fill: tokens.fg,
          lineHeight: kit.lineHeight({ size: KEY_SIZE }),
          shift: kit.baselineShift({ size: KEY_SIZE }),
        })
      )
    }),
  )
  return items.length ? h('g', { class: 'legend' }, ...items) : ''
}

/** Where a label's text anchors: its edge nearest the dot when it sits to one side. */
function labelAnchor({ node, box }: { node: LayoutNode; box: Box }) {
  if (box.x >= node.x) return { x: box.x, anchor: 'start' as const }
  if (box.x + box.w <= node.x) return { x: box.x + box.w, anchor: 'end' as const }
  return { x: box.x + box.w / 2, anchor: 'middle' as const }
}

/** A variable: a dot filled for its kind and holding its trend, with its label beside it. */
function drawNode({
  node,
  label,
  box,
  fill,
  trend,
  ctx,
}: {
  node: LayoutNode
  label: string
  box: Box
  fill?: string
  trend?: Trend
  ctx: Context
}): string {
  const { tokens, text: kit } = ctx
  const y = box.y + box.h / 2
  return h(
    'g',
    target({ id: node.id, kind: 'variable', tint: tokens.muted }),
    h('circle', {
      cx: n(node.x),
      cy: n(node.y),
      r: node.r,
      fill: fill ?? tokens.surface,
      stroke: tokens.fg,
      'stroke-width': 1.5,
    }),
    trend &&
      drawTrend({ trend, cx: node.x, cy: node.y, w: 22, h: 11, ink: tokens.fg, tokens, axes: false }),
    text({
      ...labelAnchor({ node, box }),
      y,
      lines: labelLines({ label, ctx }),
      size: LABEL,
      weight: WEIGHT,
      fill: tokens.fg,
      lineHeight: kit.lineHeight({ size: LABEL }),
      shift: kit.baselineShift({ size: LABEL }),
      // A halo in the background color, so a name laid across a link still reads.
      extra: { stroke: tokens.bg, 'stroke-width': 5, 'stroke-linejoin': 'round', 'paint-order': 'stroke' },
    }),
  )
}

/** A negative link is dotted: round caps on zero-length dashes, so the line reads apart from a + link. */
export const NEGATIVE_DOTS = '0 6'

function drawEdge({ edge, id, loops, ctx }: { edge: Edge; id: string; loops: string; ctx: Context }): string {
  const stroke = edge.color?.stroke ?? ctx.tokens.muted
  const strong = edge.color?.strong ?? ctx.tokens.fg
  const negative = edge.link.polarity === '-'
  const parts = [
    h('path', {
      d: curvePath({ curve: edge.curve, t0: edge.t0, t1: edge.t1 }),
      fill: 'none',
      stroke,
      'stroke-width': negative ? 2.6 : 2,
      'stroke-linecap': 'round',
      'stroke-dasharray': negative ? NEGATIVE_DOTS : undefined,
    }),
    h('path', { d: arrowHead({ tip: edge.tip, angle: edge.heading, size: 11 }), fill: strong }),
  ]
  if (edge.link.delay) {
    const t = (edge.t0 + edge.t1) / 2
    parts.push(
      drawDelay({
        at: curvePoint({ curve: edge.curve, t }),
        heading: curveHeading({ curve: edge.curve, t }),
        color: strong,
        tokens: ctx.tokens,
      }),
    )
  }
  return h('g', { ...target({ id, kind: 'link', tint: stroke }), 'data-mm-loops': loops }, ...parts)
}

/**
 * A debugging overlay (`guides: on`): each loop's layout circle, dashed in its color, and the
 * full circle under every drawn link, thin. Links on one circle share it; hovering a circle
 * lists what lies on it (loop tags, and links by their variables' codes).
 */
function drawGuides({
  rings,
  views,
  edges,
  code,
  ctx,
}: {
  rings: Ring[]
  views: LoopView[]
  edges: Edge[]
  code: (id: string) => string
  ctx: Context
}): string {
  const circles: { center: { x: number; y: number }; r: number; stroke: string; layout: boolean; on: string[] }[] = []
  const add = (center: { x: number; y: number }, r: number, stroke: string, layout: boolean, on: string) => {
    const same = circles.find(
      (c) => Math.hypot(c.center.x - center.x, c.center.y - center.y) + Math.abs(c.r - r) < 2,
    )
    if (same) same.on.push(on)
    else circles.push({ center, r, stroke, layout, on: [on] })
  }
  const colorOf = (ring: Ring | null | undefined) =>
    views.find((v) => v.ring === ring)?.swatch.strong ?? ctx.tokens.muted
  for (const rg of rings) if (rg.circle) add(rg.circle.center, rg.circle.r, colorOf(rg), true, rg.loop.tag)
  for (const { curve, owner, link } of edges)
    if (curve.center) add(curve.center, curve.r, colorOf(owner?.ring), false, `${code(link.from)}→${code(link.to)}`)
  const drawn = circles.map(({ center, r, stroke, layout, on }) =>
    h(
      'g',
      { 'data-on': on.join(' ') },
      h('title', {}, on.join(' · ')),
      h('circle', {
        cx: n(center.x),
        cy: n(center.y),
        r: n(r),
        fill: 'none',
        stroke,
        'stroke-width': layout ? 1.5 : 0.75,
        'stroke-dasharray': layout ? '6 5' : undefined,
        opacity: layout ? 0.7 : 0.45,
        'pointer-events': 'stroke',
      }),
      h('circle', { cx: n(center.x), cy: n(center.y), r: 2.5, fill: stroke }),
    ),
  )
  return h('g', { class: 'guides' }, ...drawn)
}

/**
 * The v2 layout's shapes as guides: each circle dashed with its name (S seed, T touching, E ear
 * arc, D teardrop) at its center, a teardrop's body and the tangent lines from its hub.
 * Hovering one lists its loop, geometry, links and the variables on it with their angles.
 */
function drawV2Guides({
  layout,
  links,
  views,
  code,
  obstacles,
  ctx,
}: {
  layout: V2Layout
  links: Link[]
  views: LoopView[]
  code: (id: string) => string
  /** What's already drawn; each name goes where it covers least of it. */
  obstacles: Obstacles
  ctx: Context
}): string {
  const plan = planText({ layout, links, code }).split('\n')
  const colorOf = (tag: string | null) => views.find((v) => v.loop.tag === tag)?.swatch.strong ?? ctx.tokens.muted
  const taken: Obstacles = { boxes: [...obstacles.boxes], points: obstacles.points }
  // The name goes just outside its circle, at whichever of 16 points round it is clearest.
  const label = ({ circle, name, color }: { circle: { center: { x: number; y: number }; r: number }; name: string; color: string }) => {
    const w = ctx.text.width(name, { size: 10.5, weight: 700 }) + 4
    const spots = Array.from({ length: 16 }, (_, k) => {
      const a = -Math.PI / 2 + (k * Math.PI) / 8
      const d = circle.r + 12
      return boxAt({ center: { x: circle.center.x + Math.cos(a) * d, y: circle.center.y + Math.sin(a) * d }, w, h: 14 })
    })
    const costs = spots.map((box) => crowding({ box, obstacles: taken }))
    const box = spots[costs.indexOf(Math.min(...costs))]
    taken.boxes.push(box)
    return text({
      x: box.x + box.w / 2,
      y: box.y + box.h / 2,
      anchor: 'middle',
      lines: [name],
      size: 10.5,
      weight: 700,
      fill: color,
      lineHeight: ctx.text.lineHeight({ size: 10.5 }),
      shift: ctx.text.baselineShift({ size: 10.5 }),
    })
  }
  const drawn = layout.shapes.map((shape, index) => {
    const name = shapeName({ shapes: layout.shapes, index })
    const color = colorOf(shape.loop)
    const dashed = { fill: 'none', stroke: color, 'stroke-width': 1.2, 'stroke-dasharray': '6 5', opacity: 0.75, 'pointer-events': 'stroke' }
    if (shape.kind === 'line') return ''
    const circle = shape.kind === 'teardrop' ? shape.body : shape
    const hubId = shape.kind === 'teardrop' ? shape.hub : null
    const hub = hubId ? layout.positions.get(hubId) : null
    const spokes = hub
      ? [...layout.linkShape]
          .filter(([i, s]) => s === index && (links[i].from === hubId || links[i].to === hubId))
          .flatMap(([i]) => {
            const curve = layout.curves.get(i)
            return curve ? [h('path', { d: curvePath({ curve, t0: 0, t1: 1 }), ...dashed })] : []
          })
      : []
    return h(
      'g',
      { 'data-on': name },
      h('title', {}, plan[index]),
      h('circle', { cx: n(circle.center.x), cy: n(circle.center.y), r: n(circle.r), ...dashed }),
      h('circle', { cx: n(circle.center.x), cy: n(circle.center.y), r: 2.5, fill: color }),
      ...spokes,
      label({ circle, name: `${name} ${shape.loop ?? ''}`.trim(), color }),
    )
  })
  return h('g', { class: 'guides' }, ...drawn)
}

/** A short code per variable for `codes: on`: A, B, … Z, A1, B1, … */
function guideCode(i: number): string {
  return String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : '')
}

const KEY_LINE = 18

/** The `codes: on` key, wrapped to `width`: each variable's code and loop's tag, with its full name. */
function guideKey({ entries, width, ctx }: { entries: string[]; width: number; ctx: Context }): string[] {
  const lines = ['']
  for (const entry of entries) {
    const next = lines[lines.length - 1] ? `${lines[lines.length - 1]} · ${entry}` : entry
    if (lines[lines.length - 1] && ctx.text.width(next, { size: KEY_SIZE, weight: WEIGHT }) > width) lines.push(entry)
    else lines[lines.length - 1] = next
  }
  return lines
}

/** A centered diagram title, or nothing. */
export function drawTitle({
  title,
  width,
  ctx,
}: {
  title: string
  width: number
  ctx: Context
}): string {
  if (!title) return ''
  const size = 20
  return text({
    x: width / 2,
    y: 36,
    lines: [title],
    size,
    weight: 700,
    fill: ctx.tokens.fg,
    lineHeight: ctx.text.lineHeight({ size }),
    shift: ctx.text.baselineShift({ size }),
  })
}

/** Renders a causal loop diagram. */
export function renderCld(model: SystemsModel, ctx: Context): Drawing {
  const { tokens, text: kit } = ctx
  const { links, loops } = analyse(model)
  const { title } = model
  const nodes = measure({ model, ctx })
  const on = (key: string) => /^(on|true|yes)$/i.test(ctx.options[key] ?? '')
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const v2: V2Layout | null =
    ctx.options.layout === 'v2'
      ? span('cld:layout-v2', () =>
          layoutV2({ variables: model.variables, links, loops, radius: Object.assign((id: string) => byId.get(id)?.r ?? DOT, { label: (id: string) => byId.get(id)?.label }) }),
        )
      : null
  if (v2) for (const node of nodes) Object.assign(node, v2.positions.get(node.id) ?? { x: 0, y: 0 })
  const rings: Ring[] = v2
    ? loops.map((loop) => ({ loop, members: loop.cycle.nodes, r: 0, hold: 0, circle: null }))
    : span('cld:layout', () => layoutCld({ nodes, links, loops, rng: ctx.rng.fork('cld') }))
  const views = loopViews({ rings, loops, nodes: byId, links, trends: model.trends, ctx })
  const fills = kindFills({ model, ctx })
  const tint = !/^(off|none|false|no)$/i.test(ctx.options.tint ?? '')
  const edges = buildEdges({ links, nodes: byId, views, tint, curves: v2?.curves })
  // With short codes on, labels are placed for the code drawn, not the full name the layout
  // measured, so a code sits right by its dot.
  if (on('codes'))
    nodes.forEach((node, i) => {
      node.label = { w: textWidth({ label: guideCode(i), ctx }), h: kit.lineHeight({ size: LABEL }) }
    })
  const ids = linkIds(links)
  const obstacles: Obstacles = {
    boxes: nodes.map((node) => inflate({ box: dotBox(node), pad: 4 })),
    points: edges.flatMap((e) => e.samples),
  }
  const { labels, markers, signs } = span('cld:place', () => ({
    labels: placeLabels({ nodes, views, edges, obstacles }),
    markers: placeMarkers({ views, edges, obstacles, ctx }),
    signs: placeSigns({ edges, obstacles }),
  }))
  const frame = bounds({
    boxes: [
      ...nodes.map(dotBox),
      ...labels,
      ...markers.map((m) => m.box),
      ...signs.map((s) => boxAt({ center: s, w: 18, h: 18 })),
    ],
    points: edges.flatMap((e) => e.samples),
  })
  const margin = 28
  const top = title ? 64 : margin
  const titleW = title ? kit.width(title, { size: 20, weight: 700 }) : 0
  const width = Math.max(frame.w, titleW) + margin * 2
  const dx = margin - frame.x + (width - margin * 2 - frame.w) / 2
  const rows = legendRows({ model, width: width - margin * 2, ctx })
  const loopsOf = (i: number) => views.filter((v) => v.loop.cycle.links.includes(i)).map((v) => v.loop.tag).join(' ')
  const legendY = top + frame.h + margin / 2
  const look = tokens.look === 'sketch' ? { filter: 'url(#mm-ink)' } : {}
  const signMarks = edges.map((edge, i) =>
    edge.link.polarity === '?'
      ? ''
      : drawSign({
          polarity: edge.link.polarity,
          at: signs[i],
          color: edge.color?.strong ?? tokens.fg,
          tokens,
          kit,
        }),
  )
  const guides = on('guides')
  const codes = on('codes')
  const nameOf = (id: string) => model.labels[id] ?? id
  const codeOf = (id: string) => (codes ? guideCode(nodes.findIndex((x) => x.id === id)) : nameOf(id))
  // v2 scored its own drawing, with loops in the order they were finished.
  const score = v2
    ? v2.score
    : guides
    ? scoreDrawing({
        nodes,
        links: edges.map((e) => ({
          from: e.link.from,
          to: e.link.to,
          curve: e.curve,
        })),
        loops: views.map((v) => v.loop.cycle.nodes),
      })
    : null
  // Legibility cues not yet in the score: in the key while they prove themselves.
  const cues = guides || codes ? legibility({ edges, nodes, views, labels, markers }) : {}
  const flagged = Object.entries(cues).filter(([k, v]) => v && !/^(worst|most)/.test(k))
  const keyLines = codes
    ? guideKey({
        entries: [
          ...nodes.map((node, i) => `${guideCode(i)}: ${nameOf(node.id)}`),
          ...views.map((v) => `${v.loop.tag}: ${v.loop.name || '(unnamed)'}`),
          ...(score ? [`score ${formatScore(score)}`] : []),
          ...(flagged.length ? [`cues ${flagged.map(([k, v]) => `${k} ${v}`).join(', ')}`] : []),
        ],
        width: width - margin * 2,
        ctx,
      })
    : []
  const keyY = legendY + (rows.length ? rows.length * KEY_ROW + margin / 2 : 0)
  const body =
    drawTitle({ title, width, ctx }) +
    g(
      { x: dx, y: top - frame.y },
      guides
        ? h(
            'g',
            {
              'data-mm-score': score ? JSON.stringify(score.measures) : undefined,
              'data-mm-legibility': JSON.stringify(cues),
              'data-mm-plan': v2 ? planText({ layout: v2, links, code: codeOf }) : undefined,
            },
            v2
              ? drawV2Guides({ layout: v2, links, views, code: codeOf, obstacles, ctx })
              : drawGuides({ rings, views, edges, code: codeOf, ctx }),
          )
        : '',
      h(
        'g',
        { class: 'links', ...look },
        ...edges.map((edge) => drawEdge({ edge, id: ids[edge.index], loops: loopsOf(edge.index), ctx })),
      ),
      h(
        'g',
        { class: 'variables' },
        ...nodes.map((node, i) =>
          drawNode({
            node,
            label: codes ? guideCode(i) : nameOf(node.id),
            box: labels[i],
            fill: fills.get(`var:${node.id}`),
            trend: model.trends[node.id],
            ctx,
          }),
        ),
      ),
      h(
        'g',
        { class: 'loops' },
        ...markers.map((m) =>
          drawLoopMark({ badge: m.badge, at: m.at, kit, tokens }),
        ),
      ),
      h('g', { class: 'signs' }, ...signMarks),
    ) +
    drawLegend({ rows, fills, x: margin, y: legendY, ctx }) +
    (keyLines.length
      ? text({
          x: margin,
          y: keyY + (keyLines.length * KEY_LINE) / 2,
          anchor: 'start',
          lines: keyLines,
          size: KEY_SIZE,
          weight: WEIGHT,
          fill: tokens.muted,
          lineHeight: KEY_LINE,
          shift: kit.baselineShift({ size: KEY_SIZE }),
        })
      : '')
  const legendH =
    (rows.length ? rows.length * KEY_ROW + margin / 2 : 0) +
    (keyLines.length ? keyLines.length * KEY_LINE + margin / 2 : 0)
  const diagnostics = crowded({ model, loops }).length ? [] : tangles({ edges, nodes })
  return { width, height: top + frame.h + margin + legendH, body, title, diagnostics, css: loopHoverCss(views) }
}
