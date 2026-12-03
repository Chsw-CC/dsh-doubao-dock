#!/usr/bin/env node
/** Real demo UI captures, composed for the marketplace. No live account or model requests. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = fileURLToPath(new URL('..', import.meta.url))
// Keep report/manifest paths relative to the project while optionally redirecting generated files.
const outputRoot = process.env.DOUBAO_SCREENSHOT_OUTPUT_DIR ? resolve(process.env.DOUBAO_SCREENSHOT_OUTPUT_DIR) : root
const artifacts = join(outputRoot, 'test-results', 'market')
const assets = join(outputRoot, 'docs', 'assets')
for (const directory of [artifacts, assets]) mkdirSync(directory, { recursive: true })
const server = spawn(process.execPath, ['--import', 'tsx', 'scripts/preview.ts', '--demo'], {
  cwd: root, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
})
let browser
const errors = []
const outputs = []
const featureCaptures = []
const requests = { accountChecks: 0, checkins: 0 }
const png = buffer => `data:image/png;base64,${buffer.toString('base64')}`
const icon = png(readFileSync(join(root, 'icons', 'dsh-doubao-dock-128.png')))
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

// Layout outside the captured UI is promotional framing; the UI pixels remain unmodified.
function frame({ number, dark = false, body, note = '当前源码预览 · 演示数据 · 功能以实际安装版本为准' }) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>豆包驿站 · 插件市场展示</title><style>
  *{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
  .slide{position:relative;width:1600px;height:1000px;overflow:hidden;color:${dark ? '#f4f6fd' : '#17213b'};background:${dark ? '#111722' : '#f3f6fc'}}
  .slide:before{content:"";position:absolute;width:870px;height:870px;right:-240px;top:-240px;border-radius:50%;background:${dark ? '#1b2942' : '#e6edfd'};pointer-events:none}
  .brand{position:absolute;left:72px;top:48px;display:flex;gap:14px;align-items:center;font-size:23px;font-weight:650;letter-spacing:-.4px}
  .brand img{width:48px;height:48px;border-radius:13px}.brand span{color:${dark ? '#9aa9c2' : '#70809b'};font-size:17px;font-weight:450;margin-left:8px}
  .section{position:absolute;right:72px;top:64px;font-size:17px;letter-spacing:2px;color:${dark ? '#9eacc4' : '#71809b'}}
  h1{font-size:62px;line-height:1.22;letter-spacing:-2px;margin:0;font-weight:750}h1 em{font-style:normal;color:${dark ? '#88adff' : '#4979eb'}}
  .intro{position:absolute;left:72px;top:151px}.intro p{font-size:25px;line-height:1.65;color:${dark ? '#aebbd0' : '#66748b'};margin:20px 0 0}
  .foot{position:absolute;left:72px;right:72px;bottom:32px;display:flex;justify-content:space-between;font-size:15px;line-height:1.5;color:${dark ? '#93a1b8' : '#75819a'}}
  .foot b{font-weight:550;letter-spacing:2px}.screen{position:absolute;display:block;height:auto;border:1px solid ${dark ? '#3a465e' : '#dfe5f0'};border-radius:18px;box-shadow:0 24px 70px ${dark ? '#0006' : '#233e721b'}}
  .hero-copy{position:absolute;left:72px;top:221px;width:555px}.hero-copy h1{font-size:76px;line-height:1.22;letter-spacing:-3px}.hero-copy p{font-size:25px;color:#66748b;line-height:1.75;margin:28px 0 0}
  .tags{display:flex;gap:10px;flex-wrap:wrap;margin-top:33px;max-width:530px}.tags span{font-size:20px;padding:11px 17px;background:#fff;border:1px solid #dce4f4;border-radius:10px;color:#455574}
  .install{margin-top:38px;display:inline-flex;flex-direction:column;gap:10px;color:#75819a;font-size:16px}.install code{color:#2f4675;font-family:ui-monospace,SFMono-Regular,monospace;font-size:22px;font-weight:550;letter-spacing:-.5px}
  .steps{position:absolute;left:694px;top:817px;display:flex;align-items:center;gap:21px;font-size:20px;color:#5e6e89}.steps b{display:inline-flex;align-items:center;justify-content:center;width:29px;height:29px;background:#e3ebfc;color:#4979eb;border-radius:50%;font-size:15px;margin-right:8px}.steps i{font-style:normal;color:#a5b4cf}
  .aside{position:absolute;left:1243px;top:390px;right:60px;display:flex;flex-direction:column;gap:42px}.aside article{position:relative;padding-left:23px}.aside article:before{content:"";position:absolute;left:0;top:7px;width:4px;height:24px;background:#5686fe;border-radius:3px}.aside h2{margin:0;font-size:25px;font-weight:650;line-height:1.5}.aside p{margin:9px 0 0;color:#73819a;font-size:19px;line-height:1.7}
  .aside-models{left:1090px;top:360px;right:72px}
  .credit-copy{position:absolute;left:72px;top:235px;width:730px}.credit-copy h1{font-size:74px;line-height:1.25}.credit-copy p{font-size:25px;line-height:1.8;color:#aebbd0;margin:28px 0 0}
  .credits-points{position:absolute;left:73px;top:613px;display:grid;grid-template-columns:repeat(2,max-content);gap:15px}.credits-points span{font-size:20px;color:#bfcee7;background:#1a2436;border:1px solid #2e3d57;border-radius:9px;padding:11px 18px}
  </style><div class="slide"><div class="brand"><img src="${icon}">豆包驿站<span>DOUBAO DOCK</span></div><div class="section">DEEPSEEK HARNESS · ${String(number).padStart(2, '0')} / 04</div>${body}<div class="foot"><span>${escape(note)}</span><b>dsh-doubao-dock</b></div></div></html>`
}

try {
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Demo preview startup timed out')), 20000)
    let output = ''
    server.stdout.on('data', chunk => {
      output += chunk
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/)
      if (match) { clearTimeout(timer); resolve(match[0]) }
    })
    server.stderr.on('data', chunk => { output += chunk })
    server.once('exit', code => { clearTimeout(timer); reject(Error(`Demo preview exited ${code}: ${output.slice(-1000)}`)) })
  })
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
  const context = await browser.newContext({ viewport: { width: 1040, height: 1200 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (request.method() !== 'POST') return
    const path = new URL(request.url()).pathname
    if (path.endsWith('/accounts/check')) requests.accountChecks += 1
    if (path.endsWith('/checkin/all')) requests.checkins += 1
  })
  // An accidental external request would invalidate the privacy guarantee of these screenshots.
  await context.route('**/*', route => {
    const target = new URL(route.request().url())
    if (target.hostname !== '127.0.0.1' && target.protocol !== 'data:') {
      errors.push(`Unexpected external request: ${target.origin}`)
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(url)
  await page.getByRole('heading', { name: '账号池', exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('.dbd-pool-toolbar button')?.disabled && document.querySelector('.dbd-account[data-active=true] .dbd-pool-credits summary strong')?.textContent === '3,280')
  assert.equal(requests.accountChecks, 0, 'Opening settings must reuse the demo accounts’ recent health checks')
  assert.equal(requests.checkins, 0, 'Opening settings must not claim check-in rewards')
  assert.equal(await page.getByRole('switch', { name: '账号自动切换', exact: true }).getAttribute('aria-checked'), 'false')
  await page.getByRole('button', { name: '刷新额度', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '工作额度已刷新' }).waitFor()
  assert.equal(await page.locator('.dbd-pool-credits summary strong').count(), 2)
  assert.deepEqual(await page.locator('.dbd-pool-credits summary strong').allTextContents(), ['3,280', '3,280'])
  await page.getByRole('button', { name: '关闭提示', exact: true }).click()
  await page.evaluate(() => document.fonts.ready)
  const overviewBuffer = await page.locator('#root').screenshot({ path: join(artifacts, 'source-overview.png') })
  const overview = png(overviewBuffer)

  async function capturePanel(name) {
    const tabs = await page.locator('.dbd-tabs').boundingBox()
    const panel = await page.locator('[role="tabpanel"]').boundingBox()
    assert.ok(tabs && panel, 'The current UI must have tabs and a visible panel')
    return png(await page.screenshot({ path: join(artifacts, `source-${name}.png`), clip: { x: tabs.x - 18, y: tabs.y - 12, width: tabs.width + 36, height: panel.y + panel.height - tabs.y + 30 } }))
  }
  async function captureFeature(name) {
    await page.evaluate(() => document.fonts.ready)
    const buffer = await page.locator('#root').screenshot({ path: join(assets, name) })
    featureCaptures.push({ path: `docs/assets/${name}`, width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) })
  }
  await page.getByRole('switch', { name: '账号自动切换', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[aria-label="账号自动切换"]')?.getAttribute('aria-checked') === 'true')
  const developmentMember = page.getByRole('checkbox', { name: '将日常开发加入自动切换账号池', exact: true })
  await developmentMember.click()
  await page.waitForFunction(() => [...document.querySelectorAll('.dbd-account input[type="checkbox"]')].every(input => input.checked))
  const dismissPoolNotice = page.getByRole('button', { name: '关闭提示', exact: true })
  if (await dismissPoolNotice.count()) await dismissPoolNotice.click()
  await page.waitForFunction(() => !document.querySelector('.dbd-pool-toolbar button')?.disabled)
  await captureFeature('account-pool-demo.png')
  const accounts = await capturePanel('accounts')
  await page.getByRole('tab', { name: /^模型/ }).click()
  await page.getByRole('switch', { name: '仅显示已启用模型', exact: true }).click()
  assert.equal(await page.locator('.dbd-model').count(), 2)
  await page.getByRole('button', { name: '测试启用模型', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '启用模型测试完成' }).waitFor()
  assert.equal(await page.locator('.dbd-model-test-result[data-state="success"]').count(), 2)
  await page.getByRole('button', { name: '关闭提示', exact: true }).click()
  const models = await capturePanel('models')

  await page.getByRole('button', { name: '切换主题 ◐', exact: true }).click()
  // Remove only the development host's settings and labels, leaving the real input-slot component intact.
  const composerOnlyStyle = await page.addStyleTag({ content: '#root,.preview-bar,.preview-composer>h2,.preview-composer-note{display:none!important}.preview-composer{margin-top:370px!important}' })
  await page.locator('.preview-composer-box').scrollIntoViewIfNeeded()
  await page.getByRole('button', { name: '积分 3,280', exact: true }).click()
  const popup = page.getByRole('dialog', { name: '豆包账号与积分', exact: true })
  await popup.waitFor()
  await popup.getByRole('button', { name: '刷新所有账号积分', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.dbd-credit-pop button[aria-label="刷新所有账号积分"]')?.disabled === false)
  assert.deepEqual(await popup.locator('.dbd-credit-value').allTextContents().then(values => values.map(value => value.startsWith('3,280'))), [true, true])
  const composerBox = await page.locator('.preview-composer-box').boundingBox()
  const popupBox = await popup.boundingBox()
  assert.ok(composerBox && popupBox)
  const creditTop = Math.min(composerBox.y, popupBox.y) - 24
  const creditClip = { x: popupBox.x - 24, y: creditTop, width: composerBox.x + composerBox.width - popupBox.x + 48, height: composerBox.y + composerBox.height - creditTop + 24 }
  const credits = png(await page.screenshot({ path: join(artifacts, 'source-credits.png'), clip: creditClip }))
  const creditWidth = Math.min(658, 680 * creditClip.width / creditClip.height)

  const posterContext = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, locale: 'zh-CN', reducedMotion: 'reduce' })
  const poster = await posterContext.newPage()
  const slides = [
    { name: 'market-overview.png', number: 1, body: `<div class="hero-copy"><h1>把豆包工作，<br>带进 <em>Harness。</em></h1><p>浏览器登录，无需单独部署代理。<br>账号、模型与积分，一处管理。</p><div class="tags"><span>多账号管理</span><span>模型测试</span><span>一键签到</span></div><div class="install">在插件管理中搜索<code>dsh-doubao-dock</code></div></div><img class="screen" src="${overview}" style="left:668px;top:210px;width:860px"><div class="steps"><span><b>1</b>登录账号</span><i>→</i><span><b>2</b>启用模型</span><i>→</i><span><b>3</b>开始对话</span></div>` },
    { name: 'market-accounts.png', number: 2, body: `<div class="intro"><h1>多个账号，<em>一个面板就够。</em></h1><p>登录检查按日缓存，按需开启账号池与自动签到。</p></div><img class="screen" src="${accounts}" style="left:72px;top:320px;width:960px"><div class="aside aside-models"><article><h2>登录检查每日一次</h2><p>按账号缓存 24 小时<br>随时手动检查和刷新</p></article><article><h2>参与账号由你决定</h2><p>自动切换默认关闭<br>开启后手动勾选成员</p></article><article><h2>签到方式按需选择</h2><p>一键领取全部账号<br>自动签到默认关闭</p></article></div>`, note: '当前源码演示 · 图中已手动开启账号池，默认关闭 · 会话与备份含明文凭据' },
    { name: 'market-models.png', number: 3, body: `<div class="intro"><h1>想用的模型，<em>选好再开聊。</em></h1><p>同步在线目录，按需启用与配置，一页完成可用性测试。</p></div><img class="screen" src="${models}" style="left:72px;top:320px;width:960px"><div class="aside aside-models"><article><h2>模型列表更清爽</h2><p>只启用需要的模型<br>选择时少一点翻找</p></article><article><h2>思考配置按需调整</h2><p>思考开关、推理强度<br>与上下文预算</p></article><article><h2>测试结果清楚可见</h2><p>支持单项或批量测试<br>查看结果与耗时</p></article></div>`, note: '当前源码演示 · 模型、倍率与测试结果仅供展示 · 实际测试可能消耗工作额度' },
    { name: 'market-credits.png', number: 4, dark: true, body: `<div class="credit-copy"><h1>账号积分，<br><em>聊天时随手看。</em></h1><p>输入框旁打开账号面板。<br>查余额、刷新积分、切换账号，顺手完成。</p></div><div class="credits-points"><span>各账号余额</span><span>到期积分提示</span><span>快捷切换账号</span><span>直达设置</span></div><img class="screen" src="${credits}" style="left:${1528 - creditWidth}px;top:220px;width:${creditWidth}px;border-radius:22px">`, note: '当前源码演示 · 积分为查询快照，非实时账单 · 输入框为开发示意' },
  ]
  for (const slide of slides) {
    const html = frame(slide)
    await poster.setContent(html)
    await poster.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode())) })
    const overflow = await poster.locator('.brand,.section,.intro,.aside,.steps,.screen,.credits-points,.hero-copy,.credit-copy').evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect()
      return { name: element.className || element.tagName, bottom: rect.bottom, right: rect.right }
    }).filter(rect => rect.bottom > 935 || rect.right > 1540))
    assert.deepEqual(overflow, [], `${slide.name}: content exceeds the safe area`)
    const path = join(assets, slide.name)
    await poster.screenshot({ path })
    writeFileSync(join(artifacts, slide.name.replace('.png', '.html')), html)
    outputs.push({ path: `docs/assets/${slide.name}`, width: 1600, height: 1000 })
  }
  const manifest = JSON.parse(readFileSync(join(root, 'screenshots.json'), 'utf8'))
  assert.deepEqual(manifest, outputs.map(output => output.path), 'Marketplace must reference these four new captures in order')
  // Capture check-in after credits so the earlier screenshots retain their initial demo balance.
  await page.getByRole('button', { name: '积分 3,280', exact: true }).click()
  await popup.waitFor({ state: 'hidden' })
  await composerOnlyStyle.evaluate(element => element.remove())
  await page.getByRole('button', { name: '切换主题 ◐', exact: true }).click()
  await page.getByRole('tab', { name: /^账号/ }).click()
  await page.getByRole('button', { name: '一键签到', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '多账号签到完成：新增领取 2 个' }).waitFor()
  await page.waitForFunction(() => document.querySelectorAll('.dbd-checkin-pill[data-success="true"]').length === 2 && [...document.querySelectorAll('.dbd-pool-credits summary strong')].every(element => element.textContent === '3,300') && !document.querySelector('.dbd-pool-toolbar button')?.disabled)
  assert.equal(requests.checkins, 1, 'Only the explicit click may claim demo check-in rewards')
  assert.equal(requests.accountChecks, 0, 'Switching settings tabs must retain the recent account-check cache')
  await captureFeature('checkin-demo.png')
  await page.getByRole('button', { name: '切换主题 ◐', exact: true }).click()
  await captureFeature('dark-demo.png')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'The narrow layout must not overflow horizontally')
  await captureFeature('mobile-demo.png')
  assert.deepEqual(errors, [], 'Demo capture must not have browser errors or external requests')
  writeFileSync(join(artifacts, 'capture-report.json'), JSON.stringify({ source: 'scripts/preview.ts --demo + current client.js', outputs, featureCaptures, requests, errors }, null, 2) + '\n')
  console.log(JSON.stringify({ captures: outputs, featureCaptures, requests, demoOnly: true, errors }, null, 2))
} finally {
  await browser?.close()
  server.kill('SIGTERM')
}
