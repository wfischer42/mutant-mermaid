import { detect, type RenderOptions, resolveTheme } from '../src/index.ts'
import { renderMermaid } from '../src/mermaid/index.ts'

export type Rendered =
  | { svg: string; width: number; height: number; engine: 'ours' | 'mermaid' }
  | { error: string }

/** Workers rendering in parallel; each takes the next queued diagram when it's free. */
const POOL = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))
type Job = { id: number; source: string; options: RenderOptions; done: (r: Rendered) => void }
const queue: Job[] = []
const busy = new Map<Worker, Job>()
const idle: Worker[] = Array.from({ length: POOL }, () => {
  const worker = new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = ({ data }) => {
    const job = busy.get(worker)
    busy.delete(worker)
    job?.done('error' in data.result ? data.result : { ...data.result, engine: 'ours' })
    next(worker)
  }
  return worker
})
let ids = 0

/** Forgets diagrams not yet started, when the page is redrawn with something else. */
export function dropQueued(): void {
  queue.length = 0
}

function next(worker: Worker): void {
  const job = queue.shift()
  if (!job) return void idle.push(worker)
  busy.set(worker, job)
  worker.postMessage({ id: job.id, source: job.source, options: job.options })
}

function ours(source: string, options: RenderOptions): Promise<Rendered> {
  return new Promise((done) => {
    queue.push({ id: ids++, source, options, done })
    const worker = idle.pop()
    if (worker) next(worker)
  })
}

async function mermaid(source: string, options: RenderOptions): Promise<Rendered> {
  const tokens = resolveTheme({ theme: options.theme, dark: options.dark })
  const result = await renderMermaid({ source, tokens, background: !options.transparent })
  if ('error' in result) return result
  return { ...result, engine: 'mermaid' }
}

/**
 * Renders with our renderer when a type claims the source, otherwise with Mermaid. `engine:
 * 'mermaid'` forces Mermaid, for side-by-side comparison.
 */
export async function renderAny(
  source: string,
  options: RenderOptions & { engine?: 'mermaid' } = {},
): Promise<Rendered> {
  if (options.engine !== 'mermaid' && detect(source)) return ours(source, options)
  return mermaid(source, options)
}
