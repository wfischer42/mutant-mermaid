import { curveHeading } from './link-arc.ts'
import { REACH, reachPast, type ScoreLink } from './cld-score.ts'
import type { Edge, LoopView } from './cld-edges.ts'
import type { LayoutNode } from './cld-layout.ts'
import { inside, loopOutline, type Marker } from './cld-spots.ts'
import { type Box, contains, overlap } from './vec.ts'
import { wrapAngle } from './vec.ts'

/**
 * Legibility cues measured on a finished drawing, reported beside its score but not yet part of
 * it: each earns a place in the score once it proves to flag what a reader actually notices.
 */

/** A turn this sharp where a path passes through a variable reads as a corner. */
const KINK = (10 * Math.PI) / 180

/**
 * Corners on causal paths: at each variable with one link in and one out, how sharply the path
 * turns there. A path through such variables reads best as one smooth curve.
 */
export function kinks({ links }: { links: ScoreLink[] }): { count: number; worst: number } {
  const ids = new Set(links.flatMap((l) => [l.from, l.to]))
  let count = 0
  let worst = 0
  for (const id of ids) {
    const into = links.filter((l) => l.to === id && l.from !== id)
    const out = links.filter((l) => l.from === id && l.to !== id)
    if (into.length !== 1 || out.length !== 1) continue
    const turn = Math.abs(wrapAngle(curveHeading({ curve: into[0].curve, t: 1 }) - curveHeading({ curve: out[0].curve, t: 0 })))
    worst = Math.max(worst, turn)
    if (turn > KINK) count++
  }
  return { count, worst: Math.round((worst * 180) / Math.PI) }
}

/**
 * Where the labels and markers actually landed: markers outside their own loop, and labels that
 * sit across two links, on an arrowhead, or on another label or marker. The score only estimates room for them.
 */
export function placed({
  edges,
  views,
  labels,
  markers,
}: {
  edges: Edge[]
  views: LoopView[]
  labels: Box[]
  markers: Marker[]
}): { markersOut: number; labelsHit: number } {
  const markersOut = markers.filter((m) => !inside({ p: m.at, polygon: loopOutline({ view: m.view, edges }) })).length
  const others = (box: Box) => [...labels, ...markers.map((m) => m.box)].filter((b) => b !== box)
  // A label sits on a halo, so lying across one link is fine; two links, an arrowhead or another
  // label or marker is not.
  const labelsHit = labels.filter(
    (box) =>
      edges.filter((e) => e.samples.some((p) => contains({ box, p }))).length > 1 ||
      edges.some((e) => contains({ box, p: e.tip })) ||
      others(box).some((b) => overlap({ a: box, b }) > 0),
  ).length
  return { markersOut, labelsHit }
}

/**
 * Loops reaching well past the variables (see `reachPast`), counting those beyond REACH.
 */
export function reach({ edges, nodes }: { edges: Edge[]; nodes: LayoutNode[] }): { far: number; most: number } {
  const each = reachPast({ nodes, samples: edges.map((e) => e.samples) })
  return { far: each.filter((d) => d > REACH).length, most: Math.round(Math.max(0, ...each)) }
}

/** Every cue for a rendered drawing, for its `data-mm-legibility` attribute. */
export function legibility({
  edges,
  nodes,
  views,
  labels,
  markers,
}: {
  edges: Edge[]
  nodes: LayoutNode[]
  views: LoopView[]
  labels: Box[]
  markers: Marker[]
}): Record<string, number> {
  const links: ScoreLink[] = edges.map((e) => ({ from: e.link.from, to: e.link.to, curve: e.curve }))
  const k = kinks({ links })
  const p = placed({ edges, views, labels, markers })
  const r = reach({ edges, nodes })
  return { ...p, farLinks: r.far, mostReach: r.most, kinks: k.count, worstKink: k.worst }
}
