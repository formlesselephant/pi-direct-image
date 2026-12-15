export const TILE_WIDTH_CELLS = 28
export const GAP_CELLS = 2

export function previewRowWidth(count: number, tileWidth: number): number {
  return count * tileWidth + Math.max(0, count - 1) * GAP_CELLS
}

/** `availableWidth` excludes horizontal padding and TUI margins. */
export function previewLayout(availableWidth: number, imageCount: number): {
  tileWidth: number
  columns: number
} {
  const width = Math.floor(availableWidth)
  const tileWidth = Math.max(1, Math.min(TILE_WIDTH_CELLS, width))
  const capacity = Math.floor((width + GAP_CELLS) / (TILE_WIDTH_CELLS + GAP_CELLS))
  return { tileWidth, columns: Math.max(1, Math.min(imageCount, capacity)) }
}
