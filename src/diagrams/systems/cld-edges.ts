import type { Point } from '../../core/geometry.ts'
import type { Swatch } from '../../theme/index.ts'
import {
  type Curve,
  curveExit,
  curveHeading,
  curvePoint,
  curveSamples,
  curveStep,
} from './link-arc.ts'
import { MERGE } from './cld-score.ts'
import { type Box, boxAt, wrapAngle } from './vec.ts'
import type { Trend } from './trend.ts'
import type { Link, NamedLoop } from './model.ts'

/**
 * Causal links as drawn: the curves cld-v2.ts gives them, trimmed to the variables' dots, with
 * the tip and heading for the arrowhead and the color of the loop they belong to.
 */

/** A variable: a dot at (x, y), with room of w × h kept around it for its label. */
export interface LayoutNode {
  id: string
  w: number
  h: number
  x: number
  y: number
  /** The dot's radius. */
  r: number
  /** The label's size; where it goes is decided once the links are drawn. */
  label: { w: number; h: number }
}

/** The square around a node's dot. */
export function dotBox(node: LayoutNode): Box {
  return boxAt({ center: node, w: node.r * 2, h: node.r * 2 })
}

/** Whether `p` is within `pad` of a node's dot. */
function onDot({ node, p, pad }: { node: LayoutNode; p: Point; pad: number }): boolean {
  return Math.hypot(p.x - node.x, p.y - node.y) <= node.r + pad
}

export interface LoopView {
  loop: NamedLoop
  swatch: Swatch
  center: Point
  clockwise: boolean
  /** The behaviour over time drawn under the loop's name. */
  trend?: Trend
}

export interface Edge {
  /** Index into the link list. */
  index: number
  link: Link
  curve: Curve
  t0: number
  t1: number
  tip: Point
  heading: number
  /** Points along the drawn part, for collision checks. */
  samples: Point[]
  color: Swatch | null
  owner: LoopView | null
}

/** Signed distance of `p` from the line a→b: positive to the left of travel, on screen. */
export function leftOf({ a, b, p }: { a: Point; b: Point; p: Point }): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const d = Math.hypot(dx, dy) || 1
  return ((p.x - (a.x + b.x) / 2) * dy - (p.y - (a.y + b.y) / 2) * dx) / d
}

function trimmed({ curve, from, to }: { curve: Curve; from: LayoutNode; to: LayoutNode }) {
  const t0 = curveExit({ curve, within: (p) => onDot({ node: from, p, pad: 4 }), from: 0, to: 1 })
  const tipT = curveExit({ curve, within: (p) => onDot({ node: to, p, pad: 3 }), from: 1, to: 0 })
  return { t0, t1: Math.max(t0, tipT - curveStep({ curve, distance: 6 })), tipT }
}

/** Views come by importance, as `loops` lists them; a link takes the color of the first it is on. */
export function buildEdges({
  links,
  nodes,
  views,
  tint,
  curves,
}: {
  links: Link[]
  nodes: Map<string, LayoutNode>
  views: LoopView[]
  tint: boolean
  /** The curves the layout drew, by link index. */
  curves: Map<number, Curve>
}): Edge[] {
  const out = links.flatMap((link, index) => {
    const curve = curves.get(index)
    const from = nodes.get(link.from)
    const to = nodes.get(link.to)
    if (!curve || !from || !to) return []
    const { t0, t1, tipT } = trimmed({ curve, from, to })
    const owner = views.find((v) => v.loop.cycle.links.includes(index)) ?? null
    return [
      {
        index,
        link,
        curve,
        t0,
        t1,
        tip: curvePoint({ curve, t: tipT }),
        heading: curveHeading({ curve, t: tipT }),
        samples: curveSamples({ curve, t0, t1: tipT }),
        color: tint && owner ? owner.swatch : null,
        owner,
      },
    ]
  })
  return merged({ edges: out, nodes })
}

/**
 * Arrows arriving at a variable along one line (see MERGE) draw as one arrowhead, pointing along
 * that line: each curve's own tip turns off it, which would splay the heads apart.
 */
function merged({ edges, nodes }: { edges: Edge[]; nodes: Map<string, LayoutNode> }): Edge[] {
  return edges.map((e) => {
    const at = curveHeading({ curve: e.curve, t: 1 })
    const same = edges.filter(
      (o) => o.link.to === e.link.to && Math.abs(wrapAngle(curveHeading({ curve: o.curve, t: 1 }) - at)) < MERGE,
    )
    const to = nodes.get(e.link.to)
    if (same.length < 2 || !to) return e
    const back = Math.hypot(e.tip.x - to.x, e.tip.y - to.y)
    return { ...e, tip: { x: to.x - Math.cos(at) * back, y: to.y - Math.sin(at) * back }, heading: at }
  })
}
