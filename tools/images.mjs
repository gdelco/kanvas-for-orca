// Makes the listing images that are not screenshots: images/icon.png (drawn here) and images/cover.png (the
// Graph screenshot, images/graph.png, under the plugin's name). Run after the screenshots (docs/development.md):
//   node tools/images.mjs
// Needs Chromium (or Chrome) on this computer; nothing is downloaded.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const chrome = process.env.CHROME || ['/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync)
if (!chrome) throw new Error('Chromium not found; set CHROME to its path')

// Three columns of cards (the Board) joined by a dependency arrow (the Graph). Not the Kanvas or Orca logo.
export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f766e"/><stop offset="1" stop-color="#134e4a"/></linearGradient></defs>
  <rect width="256" height="256" rx="56" fill="url(#bg)"/>
  <g fill="#ecfdf5">
    <rect x="40" y="56" width="48" height="30" rx="8"/><rect x="40" y="96" width="48" height="30" rx="8" opacity=".55"/>
    <rect x="104" y="56" width="48" height="30" rx="8" opacity=".55"/><rect x="104" y="96" width="48" height="30" rx="8"/><rect x="104" y="136" width="48" height="30" rx="8" opacity=".55"/>
    <rect x="168" y="170" width="48" height="30" rx="8"/>
  </g>
  <path d="M64 86 C64 150 120 120 128 126 M152 111 C200 111 192 140 192 162" fill="none" stroke="#fbbf24" stroke-width="9" stroke-linecap="round"/>
  <path d="M180 156 L192 172 L204 156 Z" fill="#fbbf24"/>
</svg>`

function shoot(html, out, [w, h], transparent = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-images-'))
  try {
    const page = path.join(dir, 'page.html')
    writeFileSync(page, html)
    execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--force-color-profile=srgb', `--user-data-dir=${path.join(dir, 'profile')}`,
      `--window-size=${w},${h}`, ...(transparent ? ['--default-background-color=00000000'] : []), `--screenshot=${out}`, `file://${page}`], { stdio: 'ignore' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const reset = '<style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}</style>'
shoot(`<!doctype html>${reset}${ICON}`, path.join(root, 'images', 'icon.png'), [256, 256], true)

const graph = readFileSync(path.join(root, 'images', 'graph.png')).toString('base64')
const icon = Buffer.from(ICON).toString('base64')
shoot(`<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;width:1600px;height:1000px;overflow:hidden;font-family:"Inter","Segoe UI",system-ui,sans-serif}
  body{background:linear-gradient(135deg,#0f766e 0%,#134e4a 60%,#0b3b38 100%);color:#ecfdf5;position:relative}
  header{position:absolute;left:96px;top:72px;display:flex;align-items:center;gap:28px}
  header img{width:104px;height:104px;border-radius:24px;box-shadow:0 8px 24px rgba(0,0,0,.25)}
  h1{font-size:68px;line-height:1;margin:0;font-weight:700;letter-spacing:-1px}
  p{font-size:28px;margin:14px 0 0;color:#a7f3d0}
  .shot{position:absolute;left:96px;right:96px;top:248px;height:700px;border-radius:18px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.18)}
  .shot img{width:100%;display:block}
</style>
<header><img src="data:image/svg+xml;base64,${icon}" alt=""><div><h1>Kanvas for Orca</h1><p>Your project's task board, shared with your agents, in an Orca tab</p></div></header>
<div class="shot"><img src="data:image/png;base64,${graph}" alt=""></div>`, path.join(root, 'images', 'cover.png'), [1600, 1000])
console.log('wrote images/icon.png and images/cover.png')
