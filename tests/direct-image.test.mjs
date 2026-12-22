import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Image,
  getCapabilities,
  getCellDimensions,
  resetCapabilitiesCache,
  setCapabilities,
  setCellDimensions,
} from '@earendil-works/pi-tui'
import extension, { USER_IMAGE_ENTRY } from '../index.ts'
import { composePreviewRow, createPreviewThumbnail } from '../src/preview-compose.ts'
import { previewLayout, previewRowWidth } from '../src/preview-layout.ts'

const require = createRequire(import.meta.url)
const photon = (() => {
  try {
    return require('@silvia-odwyer/photon-node')
  } catch {
    return undefined
  }
})()

function pngImage(color, width = 1, height = 1) {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < rgba.length; i += 4) rgba.set(color, i)
  const image = new photon.PhotonImage(rgba, width, height)
  try {
    return { type: 'image', data: Buffer.from(image.get_bytes()).toString('base64'), mimeType: 'image/png' }
  } finally {
    image.free()
  }
}

function previewEntry(id, images) {
  return { type: 'custom', id, parentId: null, timestamp: new Date().toISOString(), customType: USER_IMAGE_ENTRY, data: { images } }
}

const fakeTheme = { fg: (_k, s) => s }
const imageChildren = (grid) => grid.children.filter((child) => child instanceof Image)
const kittyWidths = (lines) => lines.flatMap((line) => {
  const match = /^ *\x1b_G[^;]*,c=(\d+)(?:,|;)/.exec(line)
  return match ? [Number(match[1])] : []
})

function harness(t, initialSettings = {}) {
  let settings = initialSettings
  const originalCellDimensions = getCellDimensions()
  const handlers = new Map()
  const entryRenderers = new Map()
  const appendedEntries = []
  const notices = []
  let command

  extension({
    getSettings: () => settings,
    registerCommand(name, definition) {
      if (name === 'direct-image') command = definition
    },
    registerEntryRenderer(customType, renderer) {
      entryRenderers.set(customType, renderer)
    },
    appendEntry(customType, data) {
      appendedEntries.push({ customType, data })
    },
    on(event, handler) {
      handlers.set(event, handler)
    },
  })

  const ctx = {
    hasUI: true,
    cwd: process.cwd(),
    model: { provider: 'openai', id: 'gpt-4o', input: ['text', 'image'] },
    ui: {
      notify(text, level) {
        notices.push({ text, level })
      },
    },
  }

  t.after(() => {
    resetCapabilitiesCache()
    setCellDimensions(originalCellDimensions)
    handlers.get('session_shutdown')?.({}, ctx)
  })

  return {
    handlers,
    entryRenderers,
    appendedEntries,
    notices,
    command,
    ctx,
    setSettings(next) {
      settings = next
    },
  }
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

test('attaches valid local images on turn 1 across vision-capable providers and skips text-only models', (t) => {
  const h = harness(t)
  const dir = mkdtempSync(join(tmpdir(), 'pi-direct-image-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const spacePng = join(dir, 'my screen shot.png')
  const plainJpg = join(dir, 'photo.jpg')
  const spoofedPng = join(dir, 'not-really.png')
  writeFileSync(spacePng, PNG_BYTES)
  writeFileSync(plainJpg, JPG_BYTES)
  writeFileSync(spoofedPng, 'not an image')

  const input = h.handlers.get('input')
  assert.ok(input)

  // Vision-capable model (any provider) attaches images referenced by escaped path, @relative, file://, etc.
  const escaped = spacePng.replace(/ /g, '\\ ')
  const transformed = input(
    {
      type: 'input',
      text: `${escaped} @photo.jpg ${spoofedPng} /nonexistent/missing.png https://example.com/a.png`,
      images: undefined,
      source: 'interactive',
    },
    { ...h.ctx, cwd: dir },
  )
  assert.equal(transformed.action, 'transform')
  assert.deepEqual(transformed.images, [
    { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png' },
    { type: 'image', data: JPG_BYTES.toString('base64'), mimeType: 'image/jpeg' },
  ])

  // Also supports file:// URI references and preserves existing attached images without duplicating data.
  const uriRes = input(
    {
      type: 'input',
      text: `look at ${pathToFileURL(plainJpg).href}`,
      images: [{ type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png' }],
      source: 'interactive',
    },
    { ...h.ctx, cwd: dir, model: { provider: 'antigravity-acp', id: 'gemini-4-hydrogen', input: ['text', 'image'] } },
  )
  assert.equal(uriRes.action, 'transform')
  assert.equal(uriRes.images.length, 2)

  // Handles wrapped @path, CJK punctuation, and uppercase FILE:// URI scheme.
  const upperUri = pathToFileURL(plainJpg).href.replace(/^file:/, 'FILE:')
  for (const text of [
    '(@photo.jpg)',
    '（photo.jpg）',
    '「photo.jpg」',
    '（@photo.jpg）',
    upperUri,
  ]) {
    const res = input(
      { type: 'input', text, images: undefined, source: 'interactive' },
      { ...h.ctx, cwd: dir },
    )
    assert.equal(res.action, 'transform', `expected match for ${text}`)
    assert.deepEqual(res.images, [
      { type: 'image', data: JPG_BYTES.toString('base64'), mimeType: 'image/jpeg' },
    ])
  }

  // Text-only model is left untouched.
  const textOnly = input(
    {
      type: 'input',
      text: `@photo.jpg`,
      images: undefined,
      source: 'interactive',
    },
    { ...h.ctx, cwd: dir, model: { provider: 'groq', id: 'text-only', input: ['text'] } },
  )
  assert.equal(textOnly.action, 'continue')

  // Extension-originated input is left untouched.
  const extSource = input(
    {
      type: 'input',
      text: `@photo.jpg`,
      images: undefined,
      source: 'extension',
    },
    { ...h.ctx, cwd: dir },
  )
  assert.equal(extSource.action, 'continue')
})

test('respects images.blockImages, terminal.showImages, fixed preview width, and entry caching', (t) => {
  const h = harness(t, {
    images: { blockImages: false },
    terminal: { showImages: true, imageWidthCells: 48 },
  })
  const dir = mkdtempSync(join(tmpdir(), 'pi-direct-image-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const imgPath = join(dir, 'sample.png')
  writeFileSync(imgPath, PNG_BYTES)

  const input = h.handlers.get('input')
  const messageStart = h.handlers.get('message_start')
  const renderer = h.entryRenderers.get(USER_IMAGE_ENTRY)
  assert.ok(input && messageStart && renderer)
  assert.equal(h.handlers.has('message_end'), false, 'preview has only one write hook')

  // blockImages: true suppresses attaching image pixels.
  h.setSettings({ images: { blockImages: true }, terminal: { showImages: true } })
  const blocked = input(
    { type: 'input', text: imgPath, images: undefined, source: 'interactive' },
    { ...h.ctx, cwd: dir },
  )
  assert.equal(blocked.action, 'continue')

  // Re-enable image input and check message_start + renderer.
  h.setSettings({
    images: { blockImages: false },
    terminal: { showImages: true, imageWidthCells: 48 },
  })
  const attached = input(
    { type: 'input', text: imgPath, images: undefined, source: 'interactive' },
    { ...h.ctx, cwd: dir },
  )
  assert.equal(attached.action, 'transform')

  // Headless or assistant messages do not emit preview entries.
  messageStart(
    {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }, ...attached.images] },
    },
    { ...h.ctx, hasUI: false },
  )
  messageStart(
    {
      type: 'message_start',
      message: { role: 'assistant', content: [...attached.images] },
    },
    h.ctx,
  )
  assert.equal(h.appendedEntries.length, 0)

  // showImages: false skips emitting preview entries.
  h.setSettings({ terminal: { showImages: false } })
  messageStart(
    {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }, ...attached.images] },
    },
    h.ctx,
  )
  assert.equal(h.appendedEntries.length, 0)

  // With showImages enabled, user message appends one custom preview entry at start.
  h.setSettings({ terminal: { showImages: true, imageWidthCells: 48 } })
  messageStart(
    {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }, ...attached.images] },
    },
    h.ctx,
  )
  assert.equal(h.appendedEntries.length, 1)
  assert.equal(h.appendedEntries[0].customType, USER_IMAGE_ENTRY)

  setCapabilities({ images: 'kitty', trueColor: true, hyperLinks: false })
  assert.equal(getCapabilities().images, 'kitty')
  const entry = {
    type: 'custom',
    id: 'entry-1',
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: USER_IMAGE_ENTRY,
    data: h.appendedEntries[0].data,
  }
  const rendered = renderer(entry, { expanded: false }, fakeTheme)
  assert.ok(rendered)
  const kittyLines = rendered.render(80)
  assert.equal(imageChildren(rendered).length, 1)
  assert.equal(imageChildren(rendered)[0].options?.maxWidthCells, 28)
  assert.deepEqual(kittyWidths(kittyLines), [28])
  assert.ok(kittyLines[0]?.startsWith('  \x1b_G'), `expected 2-space indent before Kitty image: ${kittyLines[0]}`)
  assert.equal(renderer(entry, { expanded: false }, fakeTheme), rendered)

  // Clearing cache on session_start invalidates previous Container instance.
  h.handlers.get('session_start')?.({}, h.ctx)
  const freshRendered = renderer(entry, { expanded: false }, fakeTheme)
  assert.notEqual(freshRendered, rendered)

  // Verify 2-space left indent for iTerm2 (after optional cursor-up prefix) as well.
  setCapabilities({ images: 'iterm2', trueColor: true, hyperLinks: false })
  const itermEntry = { ...entry, id: 'entry-2' }
  const renderedIterm = renderer(itermEntry, { expanded: false }, fakeTheme)
  assert.ok(renderedIterm)
  const itermLines = renderedIterm.render(80)
  const itermLast = itermLines.at(-1) ?? ''
  assert.match(itermLast, /^(?:\x1b\[\d+A)*  \x1b\]1337;[^:]*;width=28;/)

  // showImages: false disables renderer even with Kitty capabilities.
  h.setSettings({ terminal: { showImages: false } })
  assert.equal(renderer(entry, { expanded: false }, fakeTheme), undefined)

  // Null capabilities disables renderer.
  h.setSettings({ terminal: { showImages: true } })
  setCapabilities({ images: null, trueColor: true, hyperLinks: false })
  assert.equal(renderer(entry, { expanded: false }, fakeTheme), undefined)
})

test('/direct-image command toggles extension behavior and reports status', async (t) => {
  const h = harness(t)
  const dir = mkdtempSync(join(tmpdir(), 'pi-direct-image-cmd-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const imgPath = join(dir, 'pic.jpg')
  writeFileSync(imgPath, JPG_BYTES)

  const input = h.handlers.get('input')
  await h.command.handler('off', h.ctx)
  assert.match(h.notices.at(-1).text, /direct-image: off/)
  assert.equal(
    input({ type: 'input', text: imgPath, images: undefined, source: 'interactive' }, { ...h.ctx, cwd: dir }).action,
    'continue',
  )

  await h.command.handler('on', h.ctx)
  assert.match(h.notices.at(-1).text, /direct-image: on/)
  assert.equal(
    input({ type: 'input', text: imgPath, images: undefined, source: 'interactive' }, { ...h.ctx, cwd: dir }).action,
    'transform',
  )

  await h.command.handler('status', h.ctx)
  assert.match(h.notices.at(-1).text, /model vision: yes/)
  assert.match(h.notices.at(-1).text, /tile: 28 \| gap: 2/)
})

test('preview columns use fixed tiles and wrap at the exact boundaries', () => {
  for (const [width, expected] of [[0, 1], [12, 1], [28, 1], [57, 1], [58, 2], [87, 2], [88, 3], [177, 5], [178, 6], [196, 6], [208, 7]]) {
    assert.deepEqual(previewLayout(width, 8), { columns: expected, tileWidth: Math.max(1, Math.min(width, 28)) })
  }
  assert.deepEqual(previewLayout(196, 1), { columns: 1, tileWidth: 28 })
  assert.equal(previewRowWidth(2, 28), 58)
  assert.equal(previewRowWidth(6, 28), 178)
})

test('row composition follows cell pixels and top-aligns portrait and landscape tiles', { skip: !photon }, () => {
  const red = [255, 0, 0, 255]
  const blue = [0, 0, 255, 255]
  const empty = [0, 0, 0, 0]
  const landscape = pngImage(red, 2, 1)
  const portrait = pngImage(blue, 1, 2)
  const png = composePreviewRow([landscape, portrait], 10)
  assert.ok(png)
  const row = photon.PhotonImage.new_from_byteslice(Buffer.from(png.data, 'base64'))
  try {
    const width = row.get_width()
    const rgba = row.get_raw_pixels()
    const pixelAt = (x, y) => [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]
    assert.equal(width, 580)
    assert.equal(row.get_height(), 420)
    assert.equal(png.widthPx, width)
    assert.equal(png.heightPx, row.get_height())
    assert.deepEqual(pixelAt(140, 0), red)
    assert.deepEqual(pixelAt(140, 139), red)
    assert.deepEqual(pixelAt(140, 140), empty)
    assert.deepEqual(pixelAt(290, 0), empty)
    assert.deepEqual(pixelAt(334, 0), empty)
    assert.deepEqual(pixelAt(335, 0), blue)
    assert.deepEqual(pixelAt(544, 419), blue)
    assert.deepEqual(pixelAt(545, 419), empty)
  } finally {
    row.free()
  }
  assert.equal(composePreviewRow([landscape, landscape], 10)?.heightPx, 140)
  const highDensity = composePreviewRow([landscape, portrait], 20)
  assert.equal(highDensity?.widthPx, 1160)
  assert.equal(highDensity?.heightPx, 840)
})

test('8 images render as 6 + 2 at 200 columns and reflow when narrowed', { skip: !photon }, (t) => {
  const h = harness(t, { terminal: { imageWidthCells: 60 } })
  const renderer = h.entryRenderers.get(USER_IMAGE_ENTRY)
  const images = Array.from({ length: 8 }, (_, i) => pngImage([30 * i, 20, 50, 255]))
  const original = images.map((image) => ({ ...image }))
  h.handlers.get('message_start')({ type: 'message_start', message: { role: 'user', content: images } }, h.ctx)
  assert.equal(h.appendedEntries.length, 1)
  assert.deepEqual(h.appendedEntries[0].data.images, original)
  setCapabilities({ images: 'kitty', trueColor: true, hyperLinks: false })
  setCellDimensions({ widthPx: 9, heightPx: 18 })
  const grid = renderer(previewEntry('grid', images), { expanded: false }, fakeTheme)
  assert.deepEqual(kittyWidths(grid.render(200)), [178, 58])
  const wideRows = imageChildren(grid)
  assert.deepEqual(kittyWidths(grid.render(201)), [178, 58])
  assert.equal(imageChildren(grid)[0], wideRows[0])
  setCellDimensions({ widthPx: 18, heightPx: 36 })
  assert.deepEqual(kittyWidths(grid.render(200)), [178, 58])
  assert.notEqual(imageChildren(grid)[0], wideRows[0], 'cell pixel size invalidates row cache')
  assert.ok(imageChildren(grid)[0].dimensions.widthPx > wideRows[0].dimensions.widthPx)
  assert.deepEqual(kittyWidths(grid.render(62)), [58, 58, 58, 58])
  assert.deepEqual(kittyWidths(grid.render(61)), Array(8).fill(28))
  assert.deepEqual(kittyWidths(grid.render(20)), Array(8).fill(16))
  assert.deepEqual(images, original)

  setCapabilities({ images: 'iterm2', trueColor: true, hyperLinks: false })
  const iterm = renderer(previewEntry('grid-iterm', images.slice(0, 3)), { expanded: false }, fakeTheme)
  const lines = iterm.render(200).filter((line) => line.includes('\x1b]1337;'))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^(?:\x1b\[\d+A)*  \x1b\]1337;[^:]*;width=88;/)
})

test('unsupported row composition falls back to 28-column vertical previews', (t) => {
  const h = harness(t)
  setCapabilities({ images: 'iterm2', trueColor: true, hyperLinks: false })
  const renderer = h.entryRenderers.get(USER_IMAGE_ENTRY)
  const image = { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png' }
  const unsupported = { ...image, mimeType: 'image/bmp' }
  assert.equal(composePreviewRow([image, unsupported], 9), undefined)
  const grid = renderer(previewEntry('fallback', [image, unsupported]), { expanded: false }, fakeTheme)
  grid.render(200)
  assert.deepEqual(imageChildren(grid).map((child) => child.options.maxWidthCells), [28, 28])
})

test('preview thumbnails shrink large images, preserve PNG alpha, and keep small or unsupported images untouched', { skip: !photon }, (t) => {
  const h = harness(t)
  const makeGradientPng = (width, height, alpha) => {
    const rgba = new Uint8Array(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        rgba[i] = (x * 13 + y * 7) % 256
        rgba[i + 1] = (x * 5 + y * 17) % 256
        rgba[i + 2] = (x * 11 + y * 3) % 256
        rgba[i + 3] = alpha
      }
    }
    const img = new photon.PhotonImage(rgba, width, height)
    try {
      return { type: 'image', data: Buffer.from(img.get_bytes()).toString('base64'), mimeType: 'image/png' }
    } finally {
      img.free()
    }
  }

  const small = pngImage([255, 0, 0, 255], 1, 1)
  assert.equal(createPreviewThumbnail(small), small)

  const unsupported = { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/bmp' }
  assert.equal(createPreviewThumbnail(unsupported), unsupported)

  const largeOpaque = makeGradientPng(1200, 1200, 255)
  const opaqueThumb = createPreviewThumbnail(largeOpaque)
  assert.equal(opaqueThumb.mimeType, 'image/jpeg')
  assert.ok(opaqueThumb.data.length < largeOpaque.data.length)
  const decodedOpaque = photon.PhotonImage.new_from_byteslice(Buffer.from(opaqueThumb.data, 'base64'))
  try {
    assert.equal(decodedOpaque.get_width(), 560)
    assert.equal(decodedOpaque.get_height(), 560)
  } finally {
    decodedOpaque.free()
  }

  const largeAlpha = makeGradientPng(1200, 1200, 128)
  const alphaThumb = createPreviewThumbnail(largeAlpha)
  assert.equal(alphaThumb.mimeType, 'image/png')
  assert.ok(alphaThumb.data.length < largeAlpha.data.length)
  const decodedAlpha = photon.PhotonImage.new_from_byteslice(Buffer.from(alphaThumb.data, 'base64'))
  try {
    assert.equal(decodedAlpha.get_width(), 560)
    assert.equal(decodedAlpha.get_height(), 560)
    assert.ok(decodedAlpha.get_raw_pixels()[3] < 255)
  } finally {
    decodedAlpha.free()
  }

  const originalData = largeOpaque.data
  h.handlers.get('message_start')(
    { type: 'message_start', message: { role: 'user', content: [largeOpaque] } },
    h.ctx,
  )
  assert.equal(largeOpaque.data, originalData)
  assert.equal(h.appendedEntries.length, 1)
  assert.equal(h.appendedEntries[0].data.images[0].mimeType, 'image/jpeg')
  assert.ok(h.appendedEntries[0].data.images[0].data.length < originalData.length)
})
