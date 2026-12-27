/**
 * Whether this page is being painted. A window that is fully covered stops painting and its picture goes stale, while
 * `visibilityState` can still say "visible". Frames are counted in the extension's own world: the page cannot see it,
 * and `tab keepalive`, which gives the page false frames, does not reach it.
 */
export async function handlePaintedFrames(action: { type: string; [key: string]: unknown }): Promise<{ success: true; data: { frames: number; ms: number } }> {
  const ms = Math.min(1000, Math.max(50, Number(action.ms) || 300))
  let frames = 0, on = true
  const count = (): void => { if (on) { frames++; requestAnimationFrame(count) } }
  requestAnimationFrame(count)
  await new Promise(resolve => setTimeout(resolve, ms))
  on = false
  return { success: true, data: { frames, ms } }
}
