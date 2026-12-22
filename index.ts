/**
 * Pi Coding Agent extension for turn-1 image attachment and single-pass inline
 * terminal image preview across all vision-capable models.
 * @module pi-direct-image
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import {
  Container,
  Image,
  Spacer,
  getCapabilities,
  getCellDimensions,
} from '@earendil-works/pi-tui'
import type { ImageContent } from '@earendil-works/pi-ai'
import { attachInputImages } from './src/input-images.ts'
import { composePreviewRow, createPreviewThumbnail, MAX_TILE_ASPECT_HEIGHT } from './src/preview-compose.ts'
import { GAP_CELLS, previewLayout, previewRowWidth, TILE_WIDTH_CELLS } from './src/preview-layout.ts'

export const USER_IMAGE_ENTRY = 'pi-direct-image-user-images'
const IMAGE_LEFT_PADDING = 2
// pi-tui's Image reserves another two cells inside render(width).
const IMAGE_WIDTH_MARGIN = 2
const CURSOR_UP_PREFIX_RE = /^(?:\x1b\[\d+A)+/
const MAX_CACHED_RENDERS = 64
const SUBCOMMANDS = [
  { value: 'status', label: 'status', description: 'Show current direct-image status' },
  { value: 'on', label: 'on', description: 'Enable turn-1 image attach & preview' },
  { value: 'off', label: 'off', description: 'Disable turn-1 image attach & preview' },
]

function isImageContent(block: unknown): block is ImageContent {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as { type?: unknown }).type === 'image' &&
    typeof (block as { data?: unknown }).data === 'string' &&
    typeof (block as { mimeType?: unknown }).mimeType === 'string'
  )
}

function modelSupportsImages(ctx: Pick<ExtensionContext, 'model'>): boolean {
  return (
    Array.isArray(ctx.model?.input) && ctx.model.input.includes('image')
  )
}

function imageLeftPadding(width: number): number {
  return width > IMAGE_LEFT_PADDING ? IMAGE_LEFT_PADDING : 0
}

function indentRenderedImageLines(lines: readonly string[], padding: number): readonly string[] {
  if (padding === 0) return lines
  const spaces = ' '.repeat(padding)
  return lines.map((line) => {
    if (!line) return line
    const cursorUpMatch = line.match(CURSOR_UP_PREFIX_RE)
    if (cursorUpMatch) {
      const prefix = cursorUpMatch[0]
      return `${prefix}${spaces}${line.slice(prefix.length)}`
    }
    return `${spaces}${line}`
  })
}

class IndentedImage extends Image {
  private lastRenderWidth?: number
  private lastRenderLines?: readonly string[]

  override invalidate(): void {
    this.lastRenderWidth = undefined
    this.lastRenderLines = undefined
    super.invalidate()
  }

  override render(width: number): readonly string[] {
    if (this.lastRenderLines && this.lastRenderWidth === width) {
      return this.lastRenderLines
    }
    const padding = imageLeftPadding(width)
    const innerWidth = Math.max(1, width - padding)
    const indented = indentRenderedImageLines(super.render(innerWidth), padding)
    this.lastRenderWidth = width
    this.lastRenderLines = indented
    return indented
  }
}

class PreviewGrid extends Container {
  private layoutKey?: string
  private images: readonly ImageContent[]
  private fallbackColor: (text: string) => string

  constructor(images: readonly ImageContent[], fallbackColor: (text: string) => string) {
    super()
    this.images = images
    this.fallbackColor = fallbackColor
  }

  private addPreview(data: string, mimeType: string, maxWidthCells: number, maxHeightCells: number): void {
    if (this.children.length > 0) this.addChild(new Spacer(1))
    this.addChild(new IndentedImage(data, mimeType, { fallbackColor: this.fallbackColor }, { maxWidthCells, maxHeightCells }))
  }

  override render(width: number): readonly string[] {
    const { columns, tileWidth } = previewLayout(
      width - imageLeftPadding(width) - IMAGE_WIDTH_MARGIN,
      this.images.length,
    )
    const { widthPx, heightPx } = getCellDimensions()
    const layoutKey = `${columns}:${tileWidth}:${widthPx}:${heightPx}`
    if (this.layoutKey !== layoutKey) {
      this.layoutKey = layoutKey
      this.clear()
      const rowsForAspect = (cols: number, heightOverWidth: number) =>
        Math.max(1, Math.ceil(cols * widthPx / heightPx * heightOverWidth))
      for (let i = 0; i < this.images.length; i += columns) {
        const row = this.images.slice(i, i + columns)
        const png = composePreviewRow(row, widthPx)
        if (png !== undefined) {
          const rowWidth = previewRowWidth(row.length, tileWidth)
          const rowHeight = rowsForAspect(rowWidth, png.heightPx / png.widthPx)
          this.addPreview(png.data, 'image/png', rowWidth, rowHeight)
        } else {
          const tileHeight = rowsForAspect(tileWidth, MAX_TILE_ASPECT_HEIGHT)
          for (const image of row) this.addPreview(image.data, image.mimeType, tileWidth, tileHeight)
        }
      }
    }
    return super.render(width)
  }
}

/**
 * Register the pi-direct-image extension hooks, renderer, and `/direct-image` command.
 */
export default function registerDirectImageExtension(pi: ExtensionAPI): void {
  let enabled = true
  const renderedUserImageEntries = new Map<string, Container>()

  const getSettings = () => pi.getSettings?.()

  pi.registerEntryRenderer?.<{ images?: ImageContent[] }>(
    USER_IMAGE_ENTRY,
    (entry, _options, theme) => {
      if (!getCapabilities().images) return undefined
      const settings = getSettings()
      if (settings?.terminal?.showImages === false) return undefined
      const cached = renderedUserImageEntries.get(entry.id)
      if (cached !== undefined) return cached

      const data = entry.data?.images
      const images = Array.isArray(data) ? data.filter(isImageContent) : []
      if (images.length === 0) return undefined

      const container = new PreviewGrid(images, (s) => theme.fg('toolOutput', s))
      renderedUserImageEntries.set(entry.id, container)
      if (renderedUserImageEntries.size > MAX_CACHED_RENDERS) {
        const oldest = renderedUserImageEntries.keys().next().value
        if (oldest !== undefined) renderedUserImageEntries.delete(oldest)
      }
      return container
    },
  )

  pi.on('session_start', () => {
    renderedUserImageEntries.clear()
  })

  pi.on('session_shutdown', () => {
    renderedUserImageEntries.clear()
  })

  pi.on('input', (event, ctx) => {
    if (!enabled) return { action: 'continue' }
    if (event.source === 'extension') return { action: 'continue' }
    if (!modelSupportsImages(ctx)) return { action: 'continue' }
    if (getSettings()?.images?.blockImages) return { action: 'continue' }

    const images = attachInputImages(
      event.text,
      event.images,
      ctx.cwd ?? process.cwd(),
    )
    if (images === undefined) return { action: 'continue' }
    return { action: 'transform', text: event.text, images }
  })

  // Pi emits the extension hook before the UI draws the user message. The
  // preview entry precedes the user entry both live and on session replay.
  pi.on('message_start', (event, ctx) => {
    if (!enabled || !ctx.hasUI) return
    const settings = getSettings()
    if (settings?.terminal?.showImages === false) return
    const message = event.message as { role?: unknown; content?: unknown }
    if (message.role !== 'user' || !Array.isArray(message.content)) return

    const images = message.content.filter(isImageContent)
    if (images.length > 0) {
      pi.appendEntry?.(USER_IMAGE_ENTRY, { images: images.map(createPreviewThumbnail) })
    }
  })

  pi.registerCommand('direct-image', {
    description: 'Toggle or inspect turn-1 image attachment and terminal preview',
    getArgumentCompletions: (prefix) => {
      const needle = prefix.trim().toLowerCase()
      return SUBCOMMANDS.filter((item) => item.value.startsWith(needle))
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase()
      if (arg === 'on') {
        enabled = true
        ctx.ui?.notify?.('direct-image: on', 'info')
        return
      }
      if (arg === 'off') {
        enabled = false
        ctx.ui?.notify?.('direct-image: off', 'info')
        return
      }
      if (arg === '' || arg === 'status') {
        const settings = getSettings()
        const cap = getCapabilities().images ?? 'none'
        const modelVision = modelSupportsImages(ctx) ? 'yes' : 'no'
        const blocked = settings?.images?.blockImages ? 'yes' : 'no'
        const showImages = settings?.terminal?.showImages === false ? 'no' : 'yes'
        ctx.ui?.notify?.(
          `direct-image: ${enabled ? 'on' : 'off'} | model vision: ${modelVision} | blockImages: ${blocked} | showImages: ${showImages} | tile: ${TILE_WIDTH_CELLS} | gap: ${GAP_CELLS} | terminal: ${cap}`,
          'info',
        )
        return
      }
      ctx.ui?.notify?.(
        `Unknown direct-image subcommand "${arg}". Use: status | on | off`,
        'warning',
      )
    },
  })
}
