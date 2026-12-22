import { define, type Registered } from '../../core/types.ts'
import { compare } from './compare.ts'
import { cycle } from './cycle.ts'
import { layers } from './layers.ts'
import { matrix } from './matrix.ts'

/** Slot-filling scenes: cycles, layer stacks, matrices and comparisons. */
export const templateTypes: Registered[] = [
  define(cycle),
  define(layers),
  define(matrix),
  define(compare),
]
