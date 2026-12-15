import { createRequire } from 'node:module'
import type { ImageContent } from '@earendil-works/pi-ai'
import { getImageDimensions } from '@earendil-works/pi-tui'
import { GAP_CELLS, previewRowWidth, TILE_WIDTH_CELLS } from './preview-layout.ts'

export const MAX_TILE_ASPECT_HEIGHT = 1.5
const MAX_PIXELS_PER_COLUMN = 32
const FALLBACK_PIXELS_PER_COLUMN = 8
const MAX_SOURCE_PIXELS = 4_000_000
// Allow a full row of eight images at Pi's usual 2000 × 2000 resize limit.
const MAX_ROW_SOURCE_PIXELS = 8 * MAX_SOURCE_PIXELS
const MAX_SOURCE_BASE64_LENGTH = 12 * 1024 * 1024
const MAX_ROW_PIXELS = 4_000_000

interface PhotonImage {
  free(): void
  get_width(): number
  get_height(): number
  get_raw_pixels(): Uint8Array
  get_bytes(): Uint8Array
}

interface Photon {
  PhotonImage: {
    new (rgba: Uint8Array, width: number, height: number): PhotonImage
    new_from_byteslice(bytes: Uint8Array): PhotonImage
  }
  SamplingFilter: { CatmullRom: number }
  resize(image: PhotonImage, width: number, height: number, filter: number): PhotonImage
}

const require = createRequire(import.meta.url)
let photon: Photon | null | undefined

function loadPhoton(): Photon | null {
  if (photon !== undefined) return photon
  try {
    photon = require('@silvia-odwyer/photon-node') as Photon
  } catch {
    photon = null
  }
  return photon
}

interface ComposedRow {
  data: string
  widthPx: number
  heightPx: number
}

/** Compose one row at terminal pixel density, within a bounded raster budget. */
export function composePreviewRow(
  images: readonly ImageContent[],
  cellWidthPx: number,
): ComposedRow | undefined {
  if (images.length < 2) return undefined
  const rowWidthCells = previewRowWidth(images.length, TILE_WIDTH_CELLS)
  const density = Number.isFinite(cellWidthPx) && cellWidthPx > 0
    ? Math.max(1, Math.round(cellWidthPx))
    : FALLBACK_PIXELS_PER_COLUMN
  const maxDensityForRow = Math.floor(Math.sqrt(MAX_ROW_PIXELS /
    (rowWidthCells * TILE_WIDTH_CELLS * MAX_TILE_ASPECT_HEIGHT)))
  const pixelsPerColumn = Math.min(density, MAX_PIXELS_PER_COLUMN, maxDensityForRow)
  if (pixelsPerColumn < 1) return undefined
  const tileWidth = TILE_WIDTH_CELLS * pixelsPerColumn
  const tileHeight = Math.floor(tileWidth * MAX_TILE_ASPECT_HEIGHT)
  const widthPx = rowWidthCells * pixelsPerColumn

  let sourcePixels = 0
  let heightPx = 0
  const tileSizes = []
  for (const image of images) {
    if (image.data.length > MAX_SOURCE_BASE64_LENGTH) return undefined
    const dims = getImageDimensions(image.data, image.mimeType)
    if (!dims || dims.widthPx < 1 || dims.heightPx < 1) return undefined
    const pixels = dims.widthPx * dims.heightPx
    sourcePixels += pixels
    if (pixels > MAX_SOURCE_PIXELS || sourcePixels > MAX_ROW_SOURCE_PIXELS) return undefined
    const scale = Math.min(tileWidth / dims.widthPx, tileHeight / dims.heightPx)
    const w = Math.max(1, Math.round(dims.widthPx * scale))
    const h = Math.max(1, Math.round(dims.heightPx * scale))
    tileSizes.push({ ...dims, w, h })
    heightPx = Math.max(heightPx, h)
  }

  const codec = loadPhoton()
  if (!codec) return undefined
  try {
    const rgba = new Uint8Array(widthPx * heightPx * 4)
    for (const [index, image] of images.entries()) {
      const size = tileSizes[index]
      const { w, h } = size
      const source = codec.PhotonImage.new_from_byteslice(Buffer.from(image.data, 'base64'))
      let scaled: PhotonImage | undefined
      try {
        if (source.get_width() !== size.widthPx || source.get_height() !== size.heightPx) return undefined
        if (w !== size.widthPx || h !== size.heightPx) {
          scaled = codec.resize(source, w, h, codec.SamplingFilter.CatmullRom)
        }
        const pixels = (scaled ?? source).get_raw_pixels()
        const left = index * (TILE_WIDTH_CELLS + GAP_CELLS) * pixelsPerColumn +
          Math.floor((tileWidth - w) / 2)
        for (let y = 0; y < h; y++) {
          const src = y * w * 4
          rgba.set(pixels.subarray(src, src + w * 4), (y * widthPx + left) * 4)
        }
      } finally {
        scaled?.free()
        source.free()
      }
    }
    const canvas = new codec.PhotonImage(rgba, widthPx, heightPx)
    try {
      return { data: Buffer.from(canvas.get_bytes()).toString('base64'), widthPx, heightPx }
    } finally {
      canvas.free()
    }
  } catch {
    return undefined
  }
}
