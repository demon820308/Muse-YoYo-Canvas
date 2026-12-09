import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SKILL_DIR = 'C:\\Users\\demon\\.gemini\\config\\skills\\stageshow'
const OUT_DIR = 'G:\\YoYo-Local-For-Muse\\recordings'
const SCRATCH_DIR = resolve(OUT_DIR, '.stageshow-tmp')
const PORT = 4182
const BASE_URL = `http://127.0.0.1:${PORT}`

mkdirSync(OUT_DIR, { recursive: true })
mkdirSync(SCRATCH_DIR, { recursive: true })

const { chromium } = await import(
  pathToFileURL(resolve(SKILL_DIR, 'node_modules/playwright-core/index.mjs')).href
)

async function launchBrowser() {
  for (const ch of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({
        channel: ch,
        headless: true,
        args: ['--headless=new', '--no-first-run'],
      })
    } catch {}
  }
  throw new Error('Could not launch Chrome or Edge via playwright-core')
}

function startVite() {
  const proc = spawn(
    'cmd.exe',
    ['/c', 'npx', 'vite', 'playground', '--config', 'playground/vite.config.ts', '--port', String(PORT), '--strictPort'],
    {
      cwd: SKILL_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  proc.stderr.on('data', (d) => process.stderr.write(d))
  return proc
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Vite server did not start at ${url}`)
}

function runFfmpeg(args) {
  return new Promise((res, rej) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => (err += d.toString()))
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exit ${code}: ${err.slice(-300)}`))))
  })
}

async function recordDemo(browser, name, durationMs, outMp4, stillPng) {
  const vidDir = resolve(SCRATCH_DIR, `vid-${name}`)
  rmSync(vidDir, { recursive: true, force: true })
  mkdirSync(vidDir, { recursive: true })

  // 1) Render high-res poster still for visual QA
  console.log(`[${name}] 1/3 still...`)
  const stillCtx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 3,
    reducedMotion: 'reduce',
  })
  const stillPage = await stillCtx.newPage()
  await stillPage.goto(`${BASE_URL}/?capture=${name}&still=1`, { waitUntil: 'networkidle' })
  await stillPage.addStyleTag({
    content: 'html,body,#root,#example{margin:0!important;padding:0!important;width:360px!important;height:640px!important;overflow:hidden!important;background:#0b0d12!important;}',
  })
  await stillPage.waitForTimeout(400)
  await stillPage.screenshot({ path: stillPng })
  await stillCtx.close()

  // 2) Record full 9:16 1080x1920 animation cleanly by piping screenshots -> ffmpeg (immune to Playwright recordVideo/Chrome mismatch)
  console.log(`[${name}] 2/3 recording frames -> mp4...`)
  const fps = 24
  const frameMs = 1000 / fps
  const totalFrames = Math.round((durationMs / 1000) * fps)

  const ctx = await browser.newContext({
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 3,
  })
  const page = await ctx.newPage()
  await page.addInitScript(() => {
    const s = document.createElement('style')
    s.textContent = `
      html, body, #root, #example {
        margin: 0 !important;
        padding: 0 !important;
        width: 360px !important;
        height: 640px !important;
        overflow: hidden !important;
        background: #0b0d12 !important;
      }
      #example > .ss-stage {
        width: 360px !important;
        height: 640px !important;
        border-radius: 0 !important;
      }
    `
    document.addEventListener('DOMContentLoaded', () => document.head.appendChild(s))
  })
  await page.goto(`${BASE_URL}/?capture=${name}`, { waitUntil: 'networkidle' })

  const ff = spawn(
    'ffmpeg',
    [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-r',
      String(fps),
      '-i',
      '-',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      outMp4,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] },
  )
  let ffErr = ''
  ff.stderr.on('data', (d) => (ffErr += d.toString()))

  const cdp = await ctx.newCDPSession(page)
  const t0 = Date.now()
  for (let i = 0; i < totalFrames; i++) {
    const target = t0 + i * frameMs
    const wait = target - Date.now()
    if (wait > 2) await new Promise((r) => setTimeout(r, wait))
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 94,
      clip: { x: 0, y: 0, width: 360, height: 640, scale: 3 },
    })
    ff.stdin.write(Buffer.from(data, 'base64'))
  }
  ff.stdin.end()
  await new Promise((res, rej) =>
    ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exit ${code}: ${ffErr.slice(-300)}`)))),
  )
  await ctx.close()
  console.log(`Rendered: ${outMp4}`)
}

const vite = startVite()
try {
  await waitForServer(BASE_URL)
  const browser = await launchBrowser()
  try {
    await recordDemo(
      browser,
      'yoyo-engines',
      12500,
      resolve(OUT_DIR, 'stageshow-01-engines-9x16.mp4'),
      resolve(SCRATCH_DIR, 'still-engines.png'),
    )
    await recordDemo(
      browser,
      'yoyo-agent',
      12500,
      resolve(OUT_DIR, 'stageshow-02-agent-9x16.mp4'),
      resolve(SCRATCH_DIR, 'still-agent.png'),
    )
  } finally {
    await browser.close()
  }
} finally {
  try {
    spawn('taskkill', ['/F', '/T', '/PID', String(vite.pid)], { stdio: 'ignore' })
  } catch {}
}
