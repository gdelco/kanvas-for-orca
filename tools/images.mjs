// Makes the listing images that are not screenshots: images/icon.png (drawn here) and images/cover.png (the dark
// Graph screenshot tools/cover-graph.png, 1272x834, shown 1:1 in an Orca window). Run after the screenshots
// (docs/development.md):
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

// The cover: a dark Orca window (tabs, workspaces and agents, status bar) with the Graph in its editor. The editor
// is exactly the size of tools/cover-graph.png, so nothing of the page is cut or scaled.
const graph = readFileSync(path.join(root, 'tools', 'cover-graph.png')).toString('base64')
const icon = Buffer.from(ICON).toString('base64')
const item = (dot, name, meta, active = '') => `<div class="item ${active}"><i style="background:${dot}"></i>${name}<span>${meta}</span></div>`
shoot(`<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{width:1600px;height:1000px;overflow:hidden;display:flex;align-items:center;justify-content:center;font-family:"Inter","Segoe UI",system-ui,sans-serif;
    background:radial-gradient(ellipse 80% 60% at 25% 15%,rgba(16,185,129,.22),transparent 65%),radial-gradient(ellipse 70% 55% at 85% 85%,rgba(99,102,241,.18),transparent 65%),linear-gradient(160deg,#070a0f,#0b1118 55%,#090d14)}
  .win{background:#101319;border-radius:18px;border:1px solid rgba(255,255,255,.12);box-shadow:0 36px 90px rgba(0,0,0,.75);overflow:hidden}
  .bar{height:44px;background:#131720;border-bottom:1px solid #222733;display:flex;align-items:center;padding:0 16px;gap:14px}
  .dots{display:flex;gap:7px}.dots i{width:11px;height:11px;border-radius:50%}
  .tabs{display:flex;gap:4px;margin-left:12px;height:100%;align-items:flex-end}
  .tab{height:34px;padding:0 14px;border-radius:8px 8px 0 0;display:flex;align-items:center;gap:8px;font-size:12.5px;color:#8c95a6}
  .tab.on{background:#0d0f14;color:#eef1f6;font-weight:500;border:1px solid #242a37;border-bottom-color:#0d0f14;margin-bottom:-1px}
  .tab img{width:15px;height:15px}
  .badge{margin-left:auto;font-size:11.5px;color:#8c95a6;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);padding:4px 10px;border-radius:999px}
  .main{display:flex}
  .side{width:237px;background:#11151d;border-right:1px solid #222733;padding:16px 12px;display:flex;flex-direction:column;gap:16px}
  .label{font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#677084;padding:0 8px 8px}
  .item{display:flex;align-items:center;gap:9px;padding:8px 10px;margin-bottom:4px;border-radius:8px;font-size:12.5px;color:#aeb6c5;border:1px solid transparent}
  .item.on{background:rgba(16,185,129,.12);color:#ecfdf5;border-color:rgba(16,185,129,.28)}
  .item i{width:7px;height:7px;border-radius:50%}
  .item span{margin-left:auto;font-size:10.5px;color:#6b7488}
  .approvals{margin-top:auto;padding:10px;border-radius:10px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.06);font-size:10.5px;color:#7c8599;line-height:1.4}
  .approvals b{display:flex;justify-content:space-between;font-size:11.5px;color:#d7dce6;margin-bottom:5px}
  .approvals b span{color:#34d399;background:rgba(16,185,129,.14);padding:1px 7px;border-radius:999px;font-size:10.5px}
  .editor{display:block;width:1272px;height:834px}
  .status{height:30px;background:#131720;border-top:1px solid #222733;display:flex;align-items:center;padding:0 14px;gap:16px;font-size:11.5px;color:#8c95a6}
  .status b{background:rgba(16,185,129,.16);color:#6ee7b7;padding:2px 9px;border-radius:5px}
  .status .r{margin-left:auto}.status .r,.status .r~span{color:#6c7587}
</style>
<div class="win">
  <div class="bar">
    <div class="dots"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i></div>
    <div class="tabs"><div class="tab on"><img src="data:image/svg+xml;base64,${icon}" alt="">kanvas.kanvas</div><div class="tab">⚡ claude · BT-01</div><div class="tab">✦ codex · AP-02</div></div>
    <div class="badge">trailhead · main</div>
  </div>
  <div class="main">
    <div class="side">
      <div><div class="label">Workspaces</div>${item('#34d399', 'trailhead', 'kanvas', 'on')}${item('#fbbf24', 'api-v2', '2 agents')}${item('#818cf8', 'web-app', 'idle')}</div>
      <div><div class="label">Active agents</div>${item('#fbbf24', 'claude', 'BT-01')}${item('#f472b6', 'codex', 'Review')}${item('#818cf8', 'claude', 'MP-04')}</div>
      <div class="approvals"><b>Agent approvals <span>on</span></b>Synced live with kanvas.json and the Kanvas CLI</div>
    </div>
    <img class="editor" src="data:image/png;base64,${graph}" alt="">
  </div>
  <div class="status"><b>◫ Kanvas</b><span>main · 3 agents running</span><span class="r">kanvas.json · live</span><span>Orca</span></div>
</div>`, path.join(root, 'images', 'cover.png'), [1600, 1000])
console.log('wrote images/icon.png and images/cover.png')

