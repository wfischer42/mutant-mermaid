import { describe, expect, it } from 'vitest'
import { randomCld } from '../gallery/random-cld.ts'
import { analyse } from '../src/diagrams/systems/cld.ts'
import { parseSystems } from '../src/diagrams/systems/parse.ts'

describe('randomCld', () => {
  it('gives the same diagram for the same settings, and puts every variable on a loop', () => {
    expect(randomCld({ nodes: 9, seed: 7, extra: 2 })).toBe(randomCld({ nodes: 9, seed: 7, extra: 2 }))
    for (const nodes of [3, 8, 14])
      for (const seed of [1, 2, 3]) {
        const model = parseSystems(randomCld({ nodes, seed })).model
        expect(model?.variables).toHaveLength(nodes)
        const { cycles } = analyse(model!)
        const onLoop = new Set(cycles.flatMap((c) => c.nodes))
        expect(model?.variables.filter((v) => !onLoop.has(v))).toEqual([])
      }
  })
})
