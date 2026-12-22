import {
  mix,
  OUTLINE,
  outlineOf,
  parseOklch,
  type Swatch,
  swatchFor,
  type Tokens,
  toned,
} from '../../theme/index.ts'
import type { FlowCluster, FlowModel, FlowNode, Shape, Style } from './model.ts'

/** The colors and line a node, cluster or edge is drawn with. */
export interface Paint {
  fill: string
  stroke: string
  ink: string
  width: number
  dash?: string
}

const TERMINALS = new Set<Shape>(['stadium', 'circle', 'doublecircle'])
const SOLID = new Set<Shape>(['start', 'end', 'fork'])

/** Whether a color has a hue worth keeping; pale tints like `#e0f7fa` count. */
function chromatic(color: string | undefined): boolean {
  if (!color) return false
  const parsed = parseOklch(color)
  return parsed !== null && parsed.c >= 0.02
}

function lightness(color: string): number {
  return parseOklch(color)?.l ?? 1
}

function strokeWidth(style: Style): number {
  const width = Number.parseFloat(style['stroke-width'] ?? '')
  return Number.isFinite(width) ? Math.min(4, Math.max(1, width * 0.75)) : OUTLINE.thin
}

function dashOf(style: Style): string | undefined {
  return style['stroke-dasharray'] ? '5 4' : undefined
}

/** A colored fill keeps its hue in the theme's tones; a deep fill stays deep, with light text. */
function filledPaint({ fill, tokens }: { fill: string; tokens: Tokens }): Omit<Paint, 'width'> {
  const parsed = parseOklch(fill)
  const sw = parsed ? toned({ tokens, hue: parsed.h }) : tokens.accent
  if (lightness(fill) < 0.62)
    return { fill: sw.strong, stroke: sw.strong, ink: tokens.dark ? tokens.bg : tokens.surface }
  return { fill: sw.soft, stroke: sw.stroke, ink: sw.ink }
}

/** A plain fill: a colored stroke outlines, a dark fill inverts, greys become neutral. */
function plainPaint({ style, tokens }: { style: Style; tokens: Tokens }): Omit<Paint, 'width'> {
  const { fill, stroke } = style
  if (stroke && chromatic(stroke)) {
    const sw = swatchFor({ tokens, color: stroke }) ?? tokens.accent
    return { fill: tokens.surface, stroke: sw.stroke, ink: tokens.fg }
  }
  if (fill && lightness(fill) < 0.45) return { fill: tokens.fg, stroke: tokens.fg, ink: tokens.bg }
  return { fill: tokens.sunken, stroke: tokens.muted, ink: tokens.fg }
}

/** A Mermaid `fill`/`stroke` style pulled into the theme, so authored colors harmonize. */
export function styledPaint({ style, tokens }: { style: Style; tokens: Tokens }): Paint | null {
  const { fill, stroke } = style
  if (!fill && !stroke) return null
  const colors =
    fill && chromatic(fill) ? filledPaint({ fill, tokens }) : plainPaint({ style, tokens })
  return { ...colors, width: strokeWidth(style), dash: dashOf(style) }
}

/** A node's own `class` and `style` styling, merged over `classDef default`. */
export function ownStyle({
  classes,
  style,
  model,
}: {
  classes: string[]
  style: Style
  model: FlowModel
}): Style {
  const merged: Style = { ...model.classDefs.default }
  for (const name of classes) Object.assign(merged, model.classDefs[name])
  return { ...merged, ...style }
}

function authoredSwatch({
  cluster,
  model,
  tokens,
}: {
  cluster: FlowCluster
  model: FlowModel
  tokens: Tokens
}): Swatch | null {
  const custom = ownStyle({ classes: cluster.classes, style: cluster.style, model })
  const color = custom.fill && chromatic(custom.fill) ? custom.fill : custom.stroke
  return color && chromatic(color) ? swatchFor({ tokens, color }) : null
}

/** The color of each cluster the author gave one, and of those nested in it. The rest stay neutral. */
export function clusterSwatches({
  model,
  tokens,
}: {
  model: FlowModel
  tokens: Tokens
}): Map<string, Swatch> {
  const out = new Map<string, Swatch>()
  const byId = new Map(model.clusters.map((c) => [c.id, c]))
  const resolve = (c: FlowCluster): Swatch | null => {
    const parent = c.parent ? byId.get(c.parent) : undefined
    return authoredSwatch({ cluster: c, model, tokens }) ?? (parent ? resolve(parent) : null)
  }
  for (const c of model.clusters) {
    const sw = resolve(c)
    if (sw) out.set(c.id, sw)
  }
  return out
}

/** Nesting depth of a cluster, 0 at the top level. Concurrent regions don't add a level. */
export function depthOf({ model, id }: { model: FlowModel; id: string }): number {
  let depth = 0
  let c = model.clusters.find((x) => x.id === id)
  while (c?.parent) {
    const parent: string = c.parent
    c = model.clusters.find((x) => x.id === parent)
    if (!c?.region) depth++
  }
  return depth
}

/**
 * A frame: a quiet neutral panel, or its color as a pale one with no outline, as timelines
 * tint their sections. Each level of nesting is a step deeper: neutral ones toward the text
 * color, since high-contrast themes have near-black borders.
 */
export function clusterPaint({
  sw,
  depth,
  tokens,
}: {
  sw: Swatch | undefined
  depth: number
  tokens: Tokens
}): Paint {
  if (!sw)
    return {
      fill: mix({
        from: tokens.sunken,
        to: tokens.fg,
        amount: (tokens.dark ? 0.07 : 0.032) * Math.min(2, depth),
      }),
      stroke: tokens.border,
      ink: tokens.fg,
      width: 1,
    }
  const pale = tokens.dark ? mix({ from: tokens.bg, to: sw.fill, amount: 0.7 }) : sw.fill
  const fill = mix({ from: pale, to: sw.soft, amount: Math.min(0.75, 0.4 * depth) })
  return {
    fill,
    stroke: fill,
    ink: sw.ink,
    width: 1,
  }
}

/** Colors for nodes inside a colored cluster: white cards outlined in the cluster's color. */
function groupedPaint({ node, sw, tokens }: { node: FlowNode; sw: Swatch; tokens: Tokens }): Paint {
  if (node.shape === 'diamond' || node.shape === 'choice' || TERMINALS.has(node.shape))
    return { fill: sw.soft, stroke: sw.stroke, ink: sw.ink, width: OUTLINE.thin }
  return { fill: tokens.surface, stroke: sw.stroke, ink: tokens.fg, width: OUTLINE.thin }
}

/** Default colors by role: decisions in caution, terminals in accent, the rest neutral. */
function rolePaint({
  node,
  tokens,
}: {
  node: FlowNode
  tokens: Tokens
}): Paint {
  const c = tokens.semantic.caution
  const a = tokens.accent
  if (SOLID.has(node.shape))
    return { fill: tokens.fg, stroke: tokens.fg, ink: tokens.bg, width: 1.5 }
  if (node.shape === 'note')
    return { fill: c.soft, stroke: c.stroke, ink: c.ink, width: OUTLINE.thin }
  if (node.shape === 'diamond' || node.shape === 'choice')
    return { fill: c.soft, stroke: c.stroke, ink: c.ink, width: OUTLINE.thin }
  if (TERMINALS.has(node.shape))
    return { fill: a.soft, stroke: a.stroke, ink: a.ink, width: OUTLINE.thin }
  return {
    fill: tokens.surface,
    stroke: outlineOf(tokens),
    ink: tokens.fg,
    width: OUTLINE.thin,
  }
}

export function nodePaint({
  node,
  model,
  tokens,
  swatches,
}: {
  node: FlowNode
  model: FlowModel
  tokens: Tokens
  swatches: Map<string, Swatch>
}): Paint {
  const style = ownStyle({ classes: node.classes, style: node.style, model })
  const custom = styledPaint({ style, tokens })
  if (custom) return custom
  const sw = node.parent ? swatches.get(node.parent) : undefined
  if (sw && !SOLID.has(node.shape) && node.shape !== 'note')
    return groupedPaint({ node, sw, tokens })
  return rolePaint({ node, tokens })
}
