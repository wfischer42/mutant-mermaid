import { arrowHead, roundedRect } from '../../core/geometry.ts'
import { type Diagnostic, indentTree, readLines } from '../../core/parse.ts'
import { g, h, n } from '../../core/svg.ts'
import type { Context, DiagramType, Drawing, Parsed } from '../../core/types.ts'
import {
  corner,
  OUTLINE,
  outlineOf,
  RADIUS,
  type Swatch,
  type Tokens,
  WEIGHT,
} from '../../theme/index.ts'
import {
  Bounds,
  blockHeight,
  frame,
  type Item,
  NOTE,
  readHead,
  readItem,
  sayer,
  tone,
} from './common.ts'

/**
 * Two to four columns side by side, with an arrow from each to the next:
 *
 *   before-after "Moving to trunk-based development"
 *     Before
 *       Long-lived branches
 *       Painful merges
 *     After
 *       Small daily merges
 *       Conflicts caught early
 *
 * When every column has the same number of items they line up as rows, with a small arrow
 * between each pair (`rows=false` turns that off). `style=vs` puts "vs" between
 * columns instead of arrows. `before-after` gives the first column a grey rule, the last a green one.
 */
export interface Column extends Item {
  items: Item[]
}

export interface CompareModel {
  title: string
  columns: Column[]
  rows: boolean
  style: 'arrow' | 'vs'
  beforeAfter: boolean
}

export function parseCompare(source: string): Parsed<CompareModel> {
  const [first, ...rest] = readLines(source)
  const head = readHead(first)
  const diagnostics: Diagnostic[] = []
  const columns = indentTree(rest).map((node) => ({
    ...readItem(node.line),
    items: node.children.map((child) => readItem(child.line)),
  }))
  if (columns.length < 2)
    diagnostics.push({
      line: head.line,
      message: 'A comparison needs at least two columns, each with its items indented under it.',
      severity: 'error',
    })
  if (columns.length > 4)
    diagnostics.push({
      line: columns[4].line,
      message: 'A comparison reads best with two or three columns.',
      severity: 'warning',
    })
  const even = columns.every((c) => c.items.length === columns[0]?.items.length)
  const rowsAttr = head.attrs.rows
  const rows = head.flags.has('rows') || (rowsAttr ? rowsAttr !== 'false' : even)
  const style = head.attrs.style === 'vs' || head.keyword === 'versus' ? 'vs' : 'arrow'
  return {
    model: {
      title: head.title,
      columns,
      rows,
      style,
      beforeAfter: head.keyword === 'before-after' || head.keyword === 'beforeafter',
    },
    diagnostics,
  }
}

function columnSwatch({
  tokens,
  model,
  index,
}: {
  tokens: Tokens
  model: CompareModel
  index: number
}): Swatch {
  const column = model.columns[index]
  if (column.color || !model.beforeAfter) return tone({ tokens, color: column.color, index })
  if (index === 0) return { ...tokens.semantic.neutral, stroke: tokens.faint }
  if (index === model.columns.length - 1) return tokens.semantic.positive
  return tokens.semantic.balancing
}

const PAD = 18
const GUTTER = 56
const LABEL_SIZE = 14
const HEAD_SIZE = 16
const CELL_PAD = 11

interface Cell {
  lines: string[]
  note: string[]
  h: number
}

interface Laid {
  swatch: Swatch
  heading: string[]
  note: string[]
  cells: Cell[]
  tops: number[]
}

function measureCell({ ctx, item, width }: { ctx: Context; item: Item; width: number }): Cell {
  const kit = ctx.text
  const lines = kit.wrap(item.label, { size: LABEL_SIZE, weight: WEIGHT.body, max: width })
  const note = item.note ? kit.wrap(item.note, { size: 12.5, max: width }) : []
  const textH =
    blockHeight({ kit, count: lines.length, size: LABEL_SIZE }) +
    (note.length ? 4 + blockHeight({ kit, count: note.length, size: 12.5 }) : 0)
  return { lines, note, h: textH + CELL_PAD * 2 }
}

/** Sizes every column, then sets item tops: shared row heights when rows line up. */
function layout({ model, ctx, width }: { model: CompareModel; ctx: Context; width: number }) {
  const kit = ctx.text
  const laid: Laid[] = model.columns.map((column, index) => ({
    swatch: columnSwatch({ tokens: ctx.tokens, model, index }),
    heading: kit.wrap(column.label, { size: HEAD_SIZE, weight: WEIGHT.heading, max: width - PAD * 2 }),
    note: column.note ? kit.wrap(column.note, { size: NOTE, max: width - PAD * 2 }) : [],
    cells: column.items.map((item) => measureCell({ ctx, item, width: width - PAD * 2 })),
    tops: [],
  }))
  const headH = Math.max(
    ...laid.map(
      (c) =>
        blockHeight({ kit, count: c.heading.length, size: HEAD_SIZE }) +
        (c.note.length ? 4 + blockHeight({ kit, count: c.note.length, size: NOTE }) : 0),
    ),
  )
  const start = PAD + headH + 14
  const count = Math.max(...laid.map((c) => c.cells.length))
  const rowH = Array.from({ length: count }, (_, i) =>
    Math.max(0, ...laid.map((c) => c.cells[i]?.h ?? 0)),
  )
  for (const column of laid) {
    let y = start
    column.cells.forEach((cell, i) => {
      if (model.rows) cell.h = rowH[i]
      column.tops.push(y)
      y += cell.h
    })
  }
  const bottom = Math.max(
    start + 20,
    ...laid.map((c) =>
      c.cells.length ? c.tops[c.tops.length - 1] + c.cells[c.cells.length - 1].h : start,
    ),
  )
  return { laid, start, height: bottom + 6 }
}

export function renderCompare(model: CompareModel, ctx: Context): Drawing {
  const width = model.columns.length > 2 ? 250 : 290
  const { laid, start, height } = layout({ model, ctx, width })
  const bounds = new Bounds()
  const xs = laid.map((_, i) => i * (width + GUTTER))
  bounds.add({ x: 0, y: 0, w: xs[xs.length - 1] + width, h: height })
  const panels = laid.map((column, i) => panel({ ctx, column, x: xs[i], width, height, start }))
  const links = laid
    .slice(0, -1)
    .map((from, i) => between({ ctx, model, from, x: xs[i] + width, start, height }))
  return frame({ ctx, title: model.title, body: g({}, ...panels, ...links), bounds, align: 'start' })
}

/**
 * One column: a plain card. A rule in the column's color under its heading is the only color, and
 * hairlines split the items.
 */
function panel({
  ctx,
  column,
  x,
  width,
  height,
  start,
}: {
  ctx: Context
  column: Laid
  x: number
  width: number
  height: number
  start: number
}): string {
  const { tokens, text: kit } = ctx
  const say = sayer(kit)
  const titleH = blockHeight({ kit, count: column.heading.length, size: HEAD_SIZE })
  const noteH = blockHeight({ kit, count: column.note.length, size: NOTE })
  const left = { x: PAD, anchor: 'start' } as const
  const cells = column.cells.map((cell, i) => {
    const y = column.tops[i]
    const lineH = blockHeight({ kit, count: cell.lines.length, size: LABEL_SIZE })
    const cellNoteH = blockHeight({ kit, count: cell.note.length, size: 12.5 })
    const top = y + CELL_PAD
    return g(
      {},
      i > 0 && h('path', { d: `M${PAD} ${n(y)}H${n(width - PAD)}`, stroke: tokens.border }),
      say({
        ...left,
        y: top + lineH / 2,
        lines: cell.lines,
        size: LABEL_SIZE,
        weight: WEIGHT.body,
        fill: tokens.fg,
      }),
      cell.note.length > 0 &&
        say({
          ...left,
          y: top + lineH + 4 + cellNoteH / 2,
          lines: cell.note,
          size: 12.5,
          fill: tokens.muted,
        }),
    )
  })
  return g(
    { x },
    h('path', {
      d: roundedRect({ x: 0, y: 0, w: width, h: height, r: corner({ tokens, r: RADIUS.frame }) }),
      fill: tokens.surface,
      stroke: outlineOf(tokens),
      'stroke-width': OUTLINE.thin,
    }),
    say({
      ...left,
      y: PAD + titleH / 2,
      lines: column.heading,
      size: HEAD_SIZE,
      weight: WEIGHT.heading,
      fill: tokens.fg,
    }),
    noteH > 0 &&
      say({
        ...left,
        y: PAD + titleH + 4 + noteH / 2,
        lines: column.note,
        size: NOTE,
        fill: tokens.muted,
      }),
    h('path', {
      d: `M${PAD} ${n(start - 1)}H${n(width - PAD)}`,
      stroke: column.swatch.stroke,
      'stroke-width': 2,
    }),
    ...cells,
  )
}

/** What sits between two columns: an arrow per aligned row, one arrow, or a "vs". */
function between({
  ctx,
  model,
  from,
  x,
  start,
  height,
}: {
  ctx: Context
  model: CompareModel
  from: Laid
  x: number
  start: number
  height: number
}): string {
  const { tokens } = ctx
  if (model.style === 'vs')
    return sayer(ctx.text)({
      x: x + GUTTER / 2,
      y: PAD + HEAD_SIZE / 2,
      lines: ['vs'],
      size: NOTE,
      weight: WEIGHT.body,
      fill: tokens.muted,
    })
  if (!model.rows || !from.cells.length) return arrow({ x, y: (start + height) / 2, tokens })
  return from.cells.map((cell, i) => arrow({ x, y: from.tops[i] + cell.h / 2, tokens })).join('')
}

/** A plain arrow across the gutter, drawn like a flowchart's. */
function arrow({ x, y, tokens }: { x: number; y: number; tokens: Tokens }): string {
  const tip = x + GUTTER - 7
  return g(
    {},
    h('path', { d: `M${n(x + 7)} ${n(y)}H${n(tip - 5)}`, stroke: tokens.muted, 'stroke-width': 1.5 }),
    h('path', { d: arrowHead({ tip: { x: tip, y }, angle: 0, size: 10 }), fill: tokens.muted }),
  )
}

export const compare: DiagramType<CompareModel> = {
  id: 'compare',
  keywords: ['compare', 'before-after', 'beforeafter', 'versus'],
  title: 'Compare',
  summary:
    'Two to four columns side by side with arrows between them; `before-after` marks the old grey and the new green.',
  guide: {
    useWhen: 'two to four options or states sit side by side and the contrast is the point.',
    syntax: `
Columns unindented, their items indented under them:

\`\`\`
compare "Title" style=vs
  Postgres : relational            %% a column, with an optional note
    Strong consistency             %% an item in that column
    Rich SQL : joins and views     %% an item with a note under it
  DynamoDB #amber                  %% a column with its own color
    Scales without tuning
    Pay per request
\`\`\`

- **Columns** are the unindented lines, drawn left to right in the order written. Use 2 to 4.
  Fewer than 2 is an error; a fifth warns.
- **Items** are the lines indented under a column. An item's note shows under its label. An
  item's \`#color\` is ignored, and so are lines nested under it.
- **Keywords:** \`compare\` gives each column the next palette color, as a rule under its heading.
  \`before-after\` (or \`beforeafter\`) makes the first grey, the last green and any middle ones blue; you
  still name the columns yourself ("Before", "After"). \`versus\` is \`compare\` with \`style=vs\`.
- **Between columns:** an arrow from each column to the next, so put the old or current state
  first. \`style=vs\` on the header puts "vs" there instead. Any other \`style\` value is
  ignored.
- **Rows:** when every column has the same number of items, the items line up in rows: item 1
  of each column at one height, item 2 at the next. With arrows, each row gets its own small
  arrow; otherwise there's one arrow per gap. \`rows=false\` on the header turns this off;
  \`!rows\` or \`rows=true\` turns it on. Any \`rows\` value other than \`false\` turns it on, even
  \`rows=no\`.
- **Colors:** \`#color\` on a column overrides its color. It takes a name (\`red\`, \`coral\`,
  \`orange\`, \`amber\`, \`yellow\`, \`lime\`, \`green\`, \`moss\`, \`teal\`, \`cyan\`, \`sky\`, \`blue\`,
  \`indigo\`, \`violet\`, \`purple\`, \`magenta\`, \`pink\`, \`rose\`, \`brown\`, \`grey\`) or a hex
  value like \`#e4572e\`.
- **Text:** a colon followed by a space starts the note, except inside quotes:
  \`"Plan: Pro" : yearly\`. At the end of a line, a \`#color\` (palette name or hex), \`!word\` or
  \`key=value\` is read as an option and taken out of the text; any other \`#word\`, like
  \`Ship #launch\`, stays in it. Quote a label to keep a trailing \`!word\` or \`key=value\`.`,
    example: `
before-after "Moving to trunk-based development"
  Before : long-lived feature branches
    Week-long branches
    Painful, risky merges : conflicts found at the end
    Big-bang releases
  After : small changes on main
    Daily merges behind flags
    Conflicts caught in minutes : CI runs on every push
    Ship whenever it's green`,
  },
  parse: parseCompare,
  render: renderCompare,
}
