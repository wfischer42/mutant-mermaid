import { rng } from '../src/core/rng.ts'

/**
 * Random causal loop diagrams for eyeballing the layout. Starts from one loop and grows by
 * hanging paths of new variables between variables already placed, so every variable sits on a
 * loop, as in a real diagram; then adds a few cross-links between placed variables. The same
 * seed and size give the same diagram.
 */

const NAMES = [
  'Demand', 'Prices', 'Supply', 'Profit', 'Investment', 'Capacity', 'Quality', 'Costs', 'Morale',
  'Hiring', 'Workload', 'Burnout', 'Turnover', 'Training', 'Skills', 'Revenue', 'Marketing',
  'Customers', 'Churn', 'Word of mouth', 'Market share', 'Competition', 'Innovation', 'Debt',
  'Interest rates', 'Savings', 'Population', 'Housing', 'Congestion', 'Pollution', 'Health',
  'Productivity', 'Wages', 'Inflation', 'Trust', 'Regulation', 'Customer satisfaction',
  'Backlog of support tickets', 'Time to market', 'Technical debt', 'Feature velocity',
  'Perceived risk', 'Brand reputation', 'Employee engagement', 'Infrastructure spending',
  'Tax revenue', 'Public services', 'Attractiveness', 'Migration', 'Energy use',
]

/** `extra` is how many cross-links to add once every variable is on a loop; each makes more loops. */
export function randomCld({ nodes, seed, extra = 0 }: { nodes: number; seed: number; extra?: number }): string {
  const r = rng(seed)
  const int = (lo: number, hi: number) => lo + Math.floor(r.next() * (hi - lo + 1))
  const pick = <T>(list: T[]) => list[Math.floor(r.next() * list.length)]
  const pool = [...NAMES]
  const names = Array.from({ length: Math.max(2, nodes) }, (_, i) =>
    pool.length ? pool.splice(Math.floor(r.next() * pool.length), 1)[0] : `Variable ${i + 1}`,
  )
  const links = new Map<string, [string, string]>()
  const link = (a: string, b: string) => {
    if (a !== b) links.set(`${a}\u0000${b}`, [a, b])
  }
  const fresh = [...names]
  const placed = fresh.splice(0, Math.min(fresh.length, int(2, 5)))
  placed.forEach((id, i) => link(id, placed[(i + 1) % placed.length]))
  while (fresh.length) {
    const from = pick(placed)
    const to = r.next() < 0.25 ? from : pick(placed)
    const path = fresh.splice(0, Math.min(fresh.length, int(1, 3)))
    ;[from, ...path, to].forEach((id, i, all) => i && link(all[i - 1], id))
    placed.push(...path)
  }
  for (let i = 0; i < extra; i++) link(pick(placed), pick(placed))
  const quote = (id: string) => (/^\w+$/.test(id) ? id : `"${id}"`)
  const lines = [...links.values()].map(([a, b]) => {
    const polarity = r.next() < 0.7 ? '+' : '-'
    const delay = r.next() < 0.1 ? ' ||' : ''
    return `  ${quote(a)} -> ${quote(b)} : ${polarity}${delay}`
  })
  return [`cld "Random ${nodes} · seed ${seed}"`, ...lines].join('\n')
}
