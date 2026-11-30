#!/usr/bin/env node
/**
 * Capture a pixel-perfect PNG screenshot from an ESP32 CrowPanel running
 * firmware built with CONFIG_MMT_DEBUG_SCREENSHOT=y.
 *
 * Usage:
 *   node clients/esp32/tools/screenshot.mjs --ip 192.168.1.42 --out shot.png [--app 1] [--port 8080]
 *   node clients/esp32/tools/screenshot.mjs --ip 192.168.1.42 --status
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoPkg = path.resolve(__dirname, '../../../package.json')
const require = createRequire(repoPkg)
const sharp = require('sharp')

function parseArgs(argv) {
  const out = { port: '8080' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--ip') out.ip = argv[++i]
    else if (a === '--port') out.port = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--app') out.app = argv[++i]
    else if (a === '--status') out.status = true
  }
  return out
}

function decodeBmp24(buf) {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) {
    throw new Error('Response is not a valid BMP image')
  }
  const dataOffset = buf.readUInt32LE(10)
  const width = buf.readInt32LE(18)
  const rawHeight = buf.readInt32LE(22)
  const bpp = buf.readUInt16LE(28)
  if (bpp !== 24) throw new Error(`Expected 24-bit BMP, got ${bpp}-bit`)
  const topDown = rawHeight < 0
  const height = Math.abs(rawHeight)
  const rowBytes = (width * 3 + 3) & ~3
  const rgb = Buffer.allocUnsafe(width * height * 3)

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y
    const srcOff = dataOffset + srcY * rowBytes
    const dstOff = y * width * 3
    for (let x = 0; x < width; x++) {
      rgb[dstOff + x * 3 + 0] = buf[srcOff + x * 3 + 2] // R
      rgb[dstOff + x * 3 + 1] = buf[srcOff + x * 3 + 1] // G
      rgb[dstOff + x * 3 + 2] = buf[srcOff + x * 3 + 0] // B
    }
  }
  return { width, height, rgb }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.ip) {
    console.error(
      'Usage: node clients/esp32/tools/screenshot.mjs --ip <esp32-ip> [--out shot.png] [--app <idx>] [--port 8080] [--status]',
    )
    process.exit(2)
  }

  const base = `http://${args.ip}:${args.port}`
  if (args.status) {
    const res = await fetch(`${base}/status`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    console.log(await res.text())
    return
  }

  const query = args.app !== undefined ? `?app=${encodeURIComponent(args.app)}` : ''
  const res = await fetch(`${base}/screenshot${query}`)
  if (!res.ok) {
    throw new Error(`GET ${base}/screenshot${query} failed: HTTP ${res.status} ${await res.text()}`)
  }
  const bmp = Buffer.from(await res.arrayBuffer())
  const outPath = path.resolve(args.out || 'esp32-screenshot.png')
  fs.mkdirSync(path.dirname(outPath), { recursive: true })

  if (outPath.toLowerCase().endsWith('.bmp')) {
    fs.writeFileSync(outPath, bmp)
  } else {
    const { width, height, rgb } = decodeBmp24(bmp)
    await sharp(rgb, { raw: { width, height, channels: 3 } })
      .png()
      .toFile(outPath)
  }
  console.log(`Saved ${outPath} (${bmp.length} bytes BMP)`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
