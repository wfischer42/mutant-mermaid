import { type RenderOptions, tryRender } from '../src/index.ts'

/** Renders off the page's thread, so long layouts don't freeze it. */
self.onmessage = async ({ data }: MessageEvent<{ id: number; source: string; options: RenderOptions }>) => {
  const result = await tryRender(data.source, data.options)
  // Only the drawing crosses back: the rest of a result may not clone.
  const out = 'error' in result ? result : { svg: result.svg, width: result.width, height: result.height }
  self.postMessage({ id: data.id, result: out })
}
