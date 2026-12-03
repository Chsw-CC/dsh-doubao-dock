/** Repeatable, fully offline checks for the self-contained settings prototype. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'

const root = fileURLToPath(new URL('..', import.meta.url))
const screenshots = join(root, 'docs/prototype/qa')
const routePrefix = '/plugins/dsh-doubao-dock'
const checks = [], httpRequests = [], pageErrors = [], captures = []
mkdirSync(screenshots, { recursive: true })
let browser, page

async function state() {
  return page.evaluate(async (prefix) => {
    const response = await window.fetch(prefix + '/state')
    if (!response.ok) throw new Error('无法读取离线原型状态')
    return response.json()
  }, routePrefix)
}

async function instrumentOfflineFetch() {
  await page.evaluate((prefix) => {
    const offlineFetch = window.fetch.bind(window)
    const probe = { calls: [], holdPath: null, release: null }
    window.__prototypeSmoke = probe
    window.fetch = async (input, options = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, 'https://offline-prototype.invalid')
      const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname
      probe.calls.push({ path, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null })
      if (probe.holdPath === path) {
        probe.holdPath = null
        await new Promise((resolve) => { probe.release = resolve })
        probe.release = null
      }
      return offlineFetch(input, options)
    }
  }, routePrefix)
}

function autoCheckin() { return page.getByRole('switch', { name: '自动签到', exact: true }) }

async function waitPreference(enabled) {
  await page.waitForFunction((expected) => {
    const control = document.querySelector('[role="switch"][aria-label="自动签到"]')
    return control?.getAttribute('aria-checked') === String(expected) && !control.disabled
  }, enabled)
}

async function reset() {
  await Promise.all([page.waitForEvent('load'), page.locator('#reset').click()])
  await page.getByRole('heading', { name: '账号池', exact: true }).waitFor()
  await waitPreference(false)
  await instrumentOfflineFetch()
}

async function setTheme(theme) {
  if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#theme').click()
  assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
}

async function verifyLayout(width, theme, capture) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1080 })
  await setTheme(theme)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `${width}px ${theme} 原型不得横向溢出`)
  const bounds = await autoCheckin().boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, '自动签到开关应完整位于视口内')
  if (capture) {
    const output = join(screenshots, capture)
    await page.screenshot({ path: output, fullPage: true, animations: 'disabled' })
    captures.push(output)
  }
}

try {
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 1080 }, colorScheme: 'light', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
  // An unexpected remote request is both blocked and reported as a failure.
  await context.route(/^https?:\/\//, (route) => route.abort('blockedbyclient'))
  context.on('request', (request) => { if (/^https?:\/\//.test(request.url())) httpRequests.push({ method: request.method(), url: request.url() }) })
  page = await context.newPage()
  page.setDefaultTimeout(10_000)
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('dialog', (dialog) => dialog.accept())
  await page.goto(pathToFileURL(join(root, 'docs/prototype/plugin-settings.html')).href)
  await page.getByRole('heading', { name: '账号池', exact: true }).waitFor()
  await waitPreference(false)
  await instrumentOfflineFetch()

  const initial = await state()
  assert.equal(initial.autoCheckin, false)
  assert.equal(initial.checkinEnabled, true)
  assert.ok(initial.accounts.length > 0, '原型应提供演示账号')
  assert.ok(initial.accounts.every((account) => !account.checkin), '初始演示数据不得已签到')
  assert.match(await page.locator('#dbd-auto-checkin-hint').innerText(), /北京时间每日.*全部账号/)
  const initialBalances = new Map(initial.accounts.map((account) => [account.id, account.quota.available]))
  await verifyLayout(1280, 'light', 'auto-checkin-accounts-default-light-1280.png')
  checks.push('默认关闭自动签到，初始演示账号尚未签到，并显示北京时间及全部账号范围')

  await page.evaluate(() => { window.__prototypeSmoke.holdPath = '/checkin/settings' })
  const control = await autoCheckin().elementHandle()
  await autoCheckin().click()
  await page.waitForFunction(() => document.querySelector('[aria-label="自动签到"]')?.getAttribute('aria-busy') === 'true')
  assert.equal(await autoCheckin().isDisabled(), true)
  assert.equal(await autoCheckin().getAttribute('aria-checked'), 'false', '保存中保留上次确认状态')
  await control.evaluate((button) => { button.click(); button.click() })
  assert.deepEqual(await page.evaluate(() => window.__prototypeSmoke.calls.filter((call) => call.path === '/checkin/settings')), [{ path: '/checkin/settings', method: 'POST', body: { enabled: true } }])
  await page.evaluate(() => window.__prototypeSmoke.release())
  await waitPreference(true)
  await page.waitForFunction(async (prefix) => {
    const data = await window.fetch(prefix + '/state').then((response) => response.json())
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    return data.accounts.every((account) => account.checkin?.date === today && ['success', 'already'].includes(account.checkin.status))
  }, routePrefix)
  const completed = await state()
  assert.equal(completed.autoCheckin, true)
  for (const account of completed.accounts) assert.equal(account.quota.available, initialBalances.get(account.id) + 20, `${account.label} 应只增加一次演示奖励`)
  await page.waitForFunction((count) => document.querySelectorAll('.dbd-checkin-pill[data-success="true"]').length === count, completed.accounts.length)
  await page.waitForFunction((snapshot) => {
    const accounts = [...document.querySelectorAll('.dbd-account')]
    const rowsMatch = snapshot.accounts.every((account) => {
      const row = accounts.find((element) => element.getAttribute('data-account-id') === account.id)
      return row?.querySelector('.dbd-pool-credits summary strong')?.textContent === account.quota.available.toLocaleString('zh-CN')
    })
    const active = snapshot.accounts.find((account) => account.id === snapshot.activeAccountId)
    return rowsMatch && document.querySelector('.dbd-chip-trigger')?.textContent.includes(active.quota.available.toLocaleString('zh-CN'))
  }, completed)
  checks.push('开启后自动完成全部演示账号签到，每账号增加20演示积分并同步账号行和输入框，保存中锁定开关且防止重复提交')

  await verifyLayout(1280, 'light', 'auto-checkin-accounts-light-1280.png')
  await verifyLayout(1280, 'dark')
  await verifyLayout(390, 'light')
  await verifyLayout(390, 'dark', 'auto-checkin-accounts-dark-390.png')
  checks.push('1280px和390px的明暗主题均无横向溢出，自动签到开关完整可见')

  await autoCheckin().click(); await waitPreference(false)
  assert.equal((await state()).autoCheckin, false)
  await autoCheckin().press('Space'); await waitPreference(true)
  await page.getByRole('button', { name: '一键签到', exact: true }).click()
  await page.getByRole('button', { name: '逐个签到中…', exact: true }).waitFor()
  assert.equal(await autoCheckin().isDisabled(), true, '批量操作中应禁用自动签到设置')
  await page.getByRole('status').filter({ hasText: `多账号签到完成：新增领取 0 个，今日已签到 ${initial.accounts.length} 个` }).waitFor()
  const repeated = await state()
  for (const account of repeated.accounts) assert.equal(account.quota.available, initialBalances.get(account.id) + 20, '重新开启或手动补签均不得重复发放奖励')
  await autoCheckin().click(); await waitPreference(false)
  checks.push('关闭与键盘重新开启均生效，重复补签跳过当天已签账号，批量操作期间禁用设置')

  await reset()
  const restored = await state()
  assert.equal(restored.autoCheckin, false)
  assert.equal(restored.accounts.length, initial.accounts.length)
  for (const account of restored.accounts) {
    assert.equal(account.quota.available, initialBalances.get(account.id))
    assert.equal(account.checkin, undefined)
  }
  checks.push('重置演示恢复默认关闭、初始账号、积分与未签到状态')

  await page.getByRole('button', { name: '添加账号', exact: true }).click()
  await page.getByRole('button', { name: '取消登录', exact: true }).waitFor()
  assert.equal(await autoCheckin().isDisabled(), true, '模拟登录中禁用自动签到设置')
  assert.equal((await state()).login.state, 'waiting')
  await page.getByRole('button', { name: '取消登录', exact: true }).click()
  await waitPreference(false)
  assert.equal((await state()).login.state, 'cancelled')
  checks.push('模拟登录等待期间禁用自动签到，取消后恢复')

  for (let remaining = restored.accounts.length; remaining > 0; remaining--) {
    await page.locator('.dbd-account').first().getByRole('button', { name: /^移除账号 / }).click()
    await page.waitForFunction((expected) => document.querySelectorAll('.dbd-account').length === expected, remaining - 1)
  }
  assert.equal(await autoCheckin().isDisabled(), true)
  assert.equal(await autoCheckin().getAttribute('aria-checked'), 'false')
  assert.equal((await state()).accounts.length, 0)
  checks.push('移除全部演示账号后禁用自动签到')
  await reset()

  assert.deepEqual(httpRequests, [], '离线原型不得尝试任何HTTP或HTTPS请求')
  assert.deepEqual(pageErrors, [], '浏览器不得出现页面脚本错误')
  checks.push('全程通过file://运行，零HTTP请求且无页面脚本错误')
  console.log(JSON.stringify({ ok: true, checks, screenshots: captures, httpRequests, pageErrors }, null, 2))
} catch (error) {
  console.error(JSON.stringify({ ok: false, checks, httpRequests, pageErrors }, null, 2))
  throw error
} finally {
  await browser?.close()
}
