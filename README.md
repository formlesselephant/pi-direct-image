# pi-direct-image

Turn-1 local image attachment and inline terminal preview extension for [Pi Coding Agent](https://github.com/earendil-works/pi-mono).

Extracts existing local image paths referenced in your prompt (drag-and-drop paths, quoted paths, `file://` URIs, and `@path` references) and attaches them directly on turn 1 for vision-capable models, while rendering clean inline terminal image previews in a responsive grid.

## Features

- **Direct Turn-1 Attachment**: Attaches local PNG, JPEG, GIF, and WebP files (verified by magic bytes, up to 20 MB / 8 images per prompt) directly onto the user message so vision models see pixels immediately without an extra `read` tool round-trip.
- **Inline Terminal Preview Grid**: Renders responsive multi-column image previews directly in compatible terminals (e.g. Ghostty / Kitty graphics), with automatic single-column fallback when row composition isn't available. Stores downscaled preview thumbnails in session entries (when `@silvia-odwyer/photon-node` is available) to avoid duplicating full-resolution payloads alongside user messages.
- **Respects Pi Settings**: Automatically skips when the active model lacks image input support, or when `images.blockImages` / `terminal.showImages: false` is configured.

## Install

```bash
pi install git:github.com/formlesselephant/pi-direct-image
```

Requires Node.js >= 22.19.0. Optional `@silvia-odwyer/photon-node` enables side-by-side row composition in terminal previews.

## Commands

- `/direct-image status` — Show current status, model vision support, and terminal image capability
- `/direct-image on` — Enable turn-1 image attachment and preview
- `/direct-image off` — Disable attaching new images and recording new previews (existing history previews stay rendered)

## Development

```bash
npm install
npm run check
npm test
```

## License

MIT
