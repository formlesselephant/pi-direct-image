import { createRequire } from 'node:module'
import type { ImageContent } from '@earendil-works/pi-ai'
import { getImageDimensions } from '@earendil-works/pi-tui'
import { GAP_CELLS, previewRowWidth, TILE_WIDTH_CELLS } from './preview-layout.ts'

export const MAX_TILE_ASPECT_HEIGHT = 1.5
const MAX_PIXELS_PER_COLUMN = 32
const FALLBACK_PIXELS_PER_COLUMN = 8
const THUMB_PIXELS_PER_COLUMN = 20
const THUMB_WIDTH_PX = TILE_WIDTH_CELLS * THUMB_PIXELS_PER_COLUMN
const THUMB_HEIGHT_PX = Math.floor(THUMB_WIDTH_PX * MAX_TILE_ASPECT_HEIGHT)
const THUMB_JPEG_QUALITY = 80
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
  get_bytes_jpeg(quality: number): Uint8Array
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

function hasTransparency(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) return true
  }
  return false
}

/**
 * Downscale a large image for session preview storage so custom entries avoid
 * duplicating full-resolution payloads alongside the user message.
 * Preserves alpha for transparent PNGs and falls back to the original image.
 */
export function createPreviewThumbnail(image: ImageContent): ImageContent {
  if (image.data.length > MAX_SOURCE_BASE64_LENGTH) return image
  const dims = getImageDimensions(image.data, image.mimeType)
  if (!dims || dims.widthPx < 1 || dims.heightPx < 1) return image
  if (dims.widthPx * dims.heightPx > MAX_SOURCE_PIXELS) return image
  const scale = Math.min(1, THUMB_WIDTH_PX / dims.widthPx, THUMB_HEIGHT_PX / dims.heightPx)
  if (scale >= 1) return image

  const codec = loadPhoton()
  if (!codec) return image
  try {
    const source = codec.PhotonImage.new_from_byteslice(Buffer.from(image.data, 'base64'))
    let scaled: PhotonImage | undefined
    try {
      if (source.get_width() !== dims.widthPx || source.get_height() !== dims.heightPx) return image
      const w = Math.max(1, Math.round(dims.widthPx * scale))
      const h = Math.max(1, Math.round(dims.heightPx * scale))
      scaled = codec.resize(source, w, h, codec.SamplingFilter.CatmullRom)
      const keepPng = image.mimeType === 'image/png' && hasTransparency(scaled.get_raw_pixels())
      const bytes = keepPng ? scaled.get_bytes() : scaled.get_bytes_jpeg(THUMB_JPEG_QUALITY)
      const data = Buffer.from(bytes).toString('base64')
      if (data.length >= image.data.length) return image
      return { type: 'image', data, mimeType: keepPng ? 'image/png' : 'image/jpeg' }
    } finally {
      scaled?.free()
      source.free()
    }
  } catch {
    return image
  }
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
