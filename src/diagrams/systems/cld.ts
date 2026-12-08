import { arrowHead } from '../../core/geometry.ts'
import { hitBox, target } from '../../core/hooks.ts'
import { span } from '../../core/profile.ts'
import { g, h, n, text } from '../../core/svg.ts'
import { balance } from '../../core/text.ts'
import type { Diagnostic } from '../../core/parse.ts'
import type { Context, Drawing } from '../../core/types.ts'
import { toned } from '../../theme/index.ts'
import { tangles } from './cld-check.ts'
import { legibility } from './cld-legibility.ts'
import { formatScore } from './cld-score.ts'
import { layoutV2, planText, shapeName, type V2Layout } from './cld-v2.ts'
import { buildEdges, dotBox, type Edge, type LayoutNode, type LoopView } from './cld-edges.ts'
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
  loops,
  nodes,
  links,
  trends,
  ctx,
}: {
  loops: NamedLoop[]
  nodes: Map<string, LayoutNode>
  links: Link[]
  trends: Record<string, Trend>
  ctx: Context
}): LoopView[] {
  return loops.map((loop) => {
    const points = loop.cycle.nodes.flatMap((id) => nodes.get(id) ?? [])
    return {
      loop,
      swatch: loopSwatch({ tokens: ctx.tokens, kind: loop.kind }),
      center: centroid(points),
      clockwise: signedArea(points) >= 0,
      trend: trends[loop.tag] ?? loopTrend({ loop, links }),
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
/**
 * Pointing at a loop's marker or name fades every variable, link, sign and other marker not on
 * that loop. Pure CSS, so it works in a standalone SVG as well as in a host app.
 */
function loopHoverCss(views: LoopView[]): string {
  return views
    .map(({ loop: { tag } }) => {
      const t = JSON.stringify(tag)
      return `svg:has([data-mm-kind=loop][data-mm-id=${t}]:hover) [data-mm-loops]:not([data-mm-loops~=${t}]){opacity:.25}`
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
  loops,
  ctx,
}: {
  node: LayoutNode
  label: string
  box: Box
  fill?: string
  trend?: Trend
  /** The tags of the loops it's on, space-separated, for the loop hover. */
  loops: string
  ctx: Context
}): string {
  const { tokens, text: kit } = ctx
  const y = box.y + box.h / 2
  return h(
    'g',
    { ...target({ id: node.id, kind: 'variable', tint: tokens.muted }), 'data-mm-loops': loops },
    hitBox(bounds({ boxes: [dotBox(node), box], points: [] })),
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
 * A debugging overlay (`guides: on`): the layout's shapes, each circle dashed with its name (S
 * seed, T touching, E ear arc, D teardrop) at its center, a teardrop's body and the tangent lines
 * from its hub. Hovering one lists its loop, geometry, links and the variables on it with their angles.
 */
function drawGuides({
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

/** Lays the variables out with cld-v2.ts and draws each link along the curve it gave. */
function layOut({ model, ctx }: { model: SystemsModel; ctx: Context }) {
  const { links, loops } = analyse(model)
  const nodes = measure({ model, ctx })
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const radius = Object.assign((id: string) => byId.get(id)?.r ?? DOT, { label: (id: string) => byId.get(id)?.label })
  const layout: V2Layout = span('cld:layout', () => layoutV2({ variables: model.variables, links, loops, radius }))
  for (const node of nodes) Object.assign(node, layout.positions.get(node.id) ?? { x: 0, y: 0 })
  const views = loopViews({ loops, nodes: byId, links, trends: model.trends, ctx })
  const tint = !/^(off|none|false|no)$/i.test(ctx.options.tint ?? '')
  const edges = buildEdges({ links, nodes: byId, views, tint, curves: layout.curves })
  return { links, loops, nodes, layout, views, edges }
}

type Laid = ReturnType<typeof layOut>

/**
 * Where labels, loop markers and signs go, clear of the dots and links, and the frame round it
 * all. With short codes on, labels are placed for the code drawn, not the full name the layout
 * measured, so a code sits right by its dot.
 */
function placeAll({ laid: { nodes, views, edges }, codes, ctx }: { laid: Laid; codes: boolean; ctx: Context }) {
  if (codes)
    nodes.forEach((node, i) => {
      node.label = { w: textWidth({ label: guideCode(i), ctx }), h: ctx.text.lineHeight({ size: LABEL }) }
    })
  const obstacles: Obstacles = {
    boxes: nodes.map((node) => inflate({ box: dotBox(node), pad: 4 })),
    points: edges.flatMap((e) => e.samples),
  }
  const spots = span('cld:place', () => ({
    labels: placeLabels({ nodes, views, edges, obstacles }),
    markers: placeMarkers({ views, edges, obstacles, ctx }),
    signs: placeSigns({ edges, obstacles }),
  }))
  const frame = bounds({
    boxes: [
      ...nodes.map(dotBox),
      ...spots.labels,
      ...spots.markers.map((m) => m.box),
      ...spots.signs.map((s) => boxAt({ center: s, w: 18, h: 18 })),
    ],
    points: edges.flatMap((e) => e.samples),
  })
  return { ...spots, obstacles, frame }
}

type Spots = ReturnType<typeof placeAll>

/**
 * The `codes: on` key: each variable's code and loop's tag with its full name, the layout's
 * score, and legibility cues not yet in the score, kept in the key while they prove themselves.
 */
function codeKey({
  model,
  laid: { nodes, views, layout },
  cues,
  width,
  ctx,
}: {
  model: SystemsModel
  laid: Laid
  cues: Record<string, number>
  width: number
  ctx: Context
}): string[] {
  const flagged = Object.entries(cues).filter(([k, v]) => v && !/^(worst|most)/.test(k))
  return guideKey({
    entries: [
      ...nodes.map((node, i) => `${guideCode(i)}: ${model.labels[node.id] ?? node.id}`),
      ...views.map((v) => `${v.loop.tag}: ${v.loop.name || '(unnamed)'}`),
      `score ${formatScore(layout.score)}`,
      ...(flagged.length ? [`cues ${flagged.map(([k, v]) => `${k} ${v}`).join(', ')}`] : []),
    ],
    width,
    ctx,
  })
}

/** The key's lines, under the legend, or nothing. */
function drawKey({ lines, x, y, ctx }: { lines: string[]; x: number; y: number; ctx: Context }): string {
  if (!lines.length) return ''
  return text({
    x,
    y: y + (lines.length * KEY_LINE) / 2,
    anchor: 'start',
    lines,
    size: KEY_SIZE,
    weight: WEIGHT,
    fill: ctx.tokens.muted,
    lineHeight: KEY_LINE,
    shift: ctx.text.baselineShift({ size: KEY_SIZE }),
  })
}

/** The diagram itself: guides when asked, then links, variables, loop markers and polarity signs. */
function drawDiagram({
  model,
  laid: { links, nodes, layout, views, edges },
  spots: { labels, markers, signs, obstacles },
  show: { codes, guides },
  cues,
  ctx,
}: {
  model: SystemsModel
  laid: Laid
  spots: Spots
  show: { codes: boolean; guides: boolean }
  cues: Record<string, number>
  ctx: Context
}): string {
  const { tokens, text: kit } = ctx
  const ids = linkIds(links)
  const fills = kindFills({ model, ctx })
  const loopsOf = (i: number) => views.filter((v) => v.loop.cycle.links.includes(i)).map((v) => v.loop.tag).join(' ')
  const loopsThrough = (id: string) => views.filter((v) => v.loop.cycle.nodes.includes(id)).map((v) => v.loop.tag).join(' ')
  const look = tokens.look === 'sketch' ? { filter: 'url(#mm-ink)' } : {}
  const nameOf = (id: string) => model.labels[id] ?? id
  const codeOf = (id: string) => (codes ? guideCode(nodes.findIndex((x) => x.id === id)) : nameOf(id))
  const signMarks = edges.map((edge, i) =>
    edge.link.polarity === '?'
      ? ''
      : h(
          'g',
          { 'data-mm-loops': loopsOf(edge.index) },
          drawSign({ polarity: edge.link.polarity, at: signs[i], color: edge.color?.strong ?? tokens.fg, tokens, kit }),
        ),
  )
  const overlay = guides
    ? h(
        'g',
        {
          'data-mm-score': JSON.stringify(layout.score.measures),
          'data-mm-legibility': JSON.stringify(cues),
          'data-mm-plan': planText({ layout, links, code: codeOf }),
        },
        drawGuides({ layout, links, views, code: codeOf, obstacles, ctx }),
      )
    : ''
  return (
    overlay +
    h(
      'g',
      { class: 'links', ...look },
      ...edges.map((edge) => drawEdge({ edge, id: ids[edge.index], loops: loopsOf(edge.index), ctx })),
    ) +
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
          loops: loopsThrough(node.id),
          ctx,
        }),
      ),
    ) +
    h(
      'g',
      { class: 'loops' },
      ...markers.map((m) =>
        h('g', { 'data-mm-loops': m.badge.tag }, drawLoopMark({ badge: m.badge, at: m.at, kit, tokens })),
      ),
    ) +
    h('g', { class: 'signs' }, ...signMarks)
  )
}

/** Renders a causal loop diagram. */
export function renderCld(model: SystemsModel, ctx: Context): Drawing {
  const { title } = model
  const on = (key: string) => /^(on|true|yes)$/i.test(ctx.options[key] ?? '')
  const show = { codes: on('codes'), guides: on('guides') }
  const laid = layOut({ model, ctx })
  const spots = placeAll({ laid, codes: show.codes, ctx })
  const { frame } = spots
  const margin = 28
  const top = title ? 64 : margin
  const titleW = title ? ctx.text.width(title, { size: 20, weight: 700 }) : 0
  const width = Math.max(frame.w, titleW) + margin * 2
  const dx = margin - frame.x + (width - margin * 2 - frame.w) / 2
  const rows = legendRows({ model, width: width - margin * 2, ctx })
  const legendY = top + frame.h + margin / 2
  const cues =
    show.guides || show.codes
      ? legibility({ edges: laid.edges, nodes: laid.nodes, views: laid.views, labels: spots.labels, markers: spots.markers })
      : {}
  const keyLines = show.codes ? codeKey({ model, laid, cues, width: width - margin * 2, ctx }) : []
  const keyY = legendY + (rows.length ? rows.length * KEY_ROW + margin / 2 : 0)
  const body =
    drawTitle({ title, width, ctx }) +
    g({ x: dx, y: top - frame.y }, drawDiagram({ model, laid, spots, show, cues, ctx })) +
    drawLegend({ rows, fills: kindFills({ model, ctx }), x: margin, y: legendY, ctx }) +
    drawKey({ lines: keyLines, x: margin, y: keyY, ctx })
  const legendH =
    (rows.length ? rows.length * KEY_ROW + margin / 2 : 0) +
    (keyLines.length ? keyLines.length * KEY_LINE + margin / 2 : 0)
  const diagnostics = crowded({ model, loops: laid.loops }).length ? [] : tangles({ edges: laid.edges, nodes: laid.nodes })
  return { width, height: top + frame.h + margin + legendH, body, title, diagnostics, css: loopHoverCss(laid.views) }
}
