/**
 * Local image path extraction for user prompts sent to vision-capable models.
 *
 * Attaches existing local image files referenced in user input (including
 * Ghostty/Finder drag-and-drop paths, quoted paths, `file://` URIs, and
 * `@path` references) directly onto the turn-1 prompt so the model receives
 * image pixels immediately without a redundant `read` tool round-trip.
 * @module pi-direct-image/input-images
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImageContent } from '@earendil-works/pi-ai'

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i
const LEADING_PUNCT_RE = /^[("'\[{（【「『]+/
const TRAILING_PUNCT_RE = /[,.;:!?。，、；：)）\]}】」』]+$/
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_INPUT_IMAGES = 8

/**
 * Detect image MIME type strictly from header bytes so renamed or corrupt
 * files are never forwarded as images.
 */
function detectImageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

function scanQuoted(
  text: string,
  start: number,
  quote: '"' | "'",
): { value: string; nextIndex: number } {
  let out = ''
  let i = start
  while (i < text.length) {
    const ch = text[i] as string
    if (ch === quote) return { value: out, nextIndex: i + 1 }
    if (
      quote === '"' &&
      ch === '\\' &&
      i + 1 < text.length &&
      (text[i + 1] === '"' || text[i + 1] === '\\')
    ) {
      out += text[i + 1]
      i += 2
      continue
    }
    out += ch
    i++
  }
  return { value: out, nextIndex: i }
}

function scanTokens(text: string): { token: string; quoted: boolean }[] {
  const tokens: { token: string; quoted: boolean }[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] as string)) i++
    if (i >= text.length) break
    if (text[i] === '@') i++
    if (i >= text.length) break
    const ch = text[i] as string
    if (ch === '"' || ch === "'") {
      const { value, nextIndex } = scanQuoted(text, i + 1, ch)
      if (value.length > 0) tokens.push({ token: value, quoted: true })
      i = nextIndex
      continue
    }
    let out = ''
    while (i < text.length && !/\s/.test(text[i] as string)) {
      const c = text[i] as string
      if (c === '\\' && i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      out += c
      i++
    }
    if (out.length > 0) tokens.push({ token: out, quoted: false })
  }
  return tokens
}

function normalizeCandidate(raw: string, cwd: string): string | undefined {
  if (raw.length === 0) return undefined
  if (/^https?:\/\//i.test(raw)) return undefined
  let candidate = raw
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return undefined
    }
  }
  if (!IMAGE_EXT_RE.test(candidate)) return undefined
  if (candidate === '~' || candidate.startsWith('~/')) {
    candidate = resolve(homedir(), candidate.slice(2))
  }
  return isAbsolute(candidate) ? candidate : resolve(cwd, candidate)
}

function candidatePathsForToken(
  token: string,
  quoted: boolean,
  cwd: string,
): string[] {
  const candidates: string[] = []
  const direct = normalizeCandidate(token, cwd)
  if (direct !== undefined) candidates.push(direct)
  if (!quoted) {
    const trimmed = token
      .replace(LEADING_PUNCT_RE, '')
      .replace(TRAILING_PUNCT_RE, '')
    if (trimmed !== token) {
      const stripped = normalizeCandidate(trimmed, cwd)
      if (stripped !== undefined && stripped !== direct) {
        candidates.push(stripped)
      }
    }
    const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : ''
    if (withoutAt.length > 0) {
      const atStripped = normalizeCandidate(withoutAt, cwd)
      if (atStripped !== undefined && !candidates.includes(atStripped)) {
        candidates.push(atStripped)
      }
    }
  }
  return candidates
}

/**
 * Extract readable image attachments referenced by path in `text`.
 * @param text - user input text.
 * @param existing - images already attached to the input event.
 * @param cwd - working directory for resolving relative paths.
 * @returns merged image array when at least one new image is attached, else undefined.
 */
export function attachInputImages(
  text: string,
  existing: readonly ImageContent[] | undefined,
  cwd: string,
): ImageContent[] | undefined {
  if (text.length === 0) return undefined
  const seenPaths = new Set<string>()
  const seenData = new Set<string>(existing?.map((img) => img.data) ?? [])
  const added: ImageContent[] = []

  for (const { token, quoted } of scanTokens(text)) {
    if (added.length >= MAX_INPUT_IMAGES) break
    for (const fullPath of candidatePathsForToken(token, quoted, cwd)) {
      if (seenPaths.has(fullPath)) continue
      seenPaths.add(fullPath)
      try {
        const stat = statSync(fullPath)
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
          continue
        }
        const bytes = readFileSync(fullPath)
        const mimeType = detectImageMime(bytes)
        if (mimeType === undefined) continue
        const data = bytes.toString('base64')
        if (!seenData.has(data)) {
          seenData.add(data)
          added.push({ type: 'image', data, mimeType })
        }
        break
      } catch {
        // Non-existent or unreadable paths remain plain text.
      }
    }
  }

  if (added.length === 0) return undefined
  return [...(existing ?? []), ...added]
}
