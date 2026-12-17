import { test, expect } from '@playwright/test'
import { E2E_SESSION_TOKEN, E2E_SIGN_OUT_TOKEN } from './fixtures.js'

// The server is seeded with one week of the experiment (23 to 27 November 2026,
// four trading days) on fake prices and recorded Trader answers.

/** Content-Security-Policy complaints seen on the page during a test. */
let blocked = /** @type {string[]} */ ([])

test.beforeEach(async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'mj_session', value: E2E_SESSION_TOKEN, url: baseURL, httpOnly: true, secure: true, sameSite: 'Strict' }])
  blocked = []
  page.on('console', (msg) => {
    if (msg.text().includes('Content Security Policy')) blocked.push(msg.text())
  })
})

// Every screen works under the server's Content-Security-Policy.
test.afterEach(() => expect(blocked).toEqual([]))

test('the Overview shows the value chart, standings and the latest recap', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('dateline')).toContainText('Day 3')
  await expect(page.getByRole('img', { name: /Daily track since day one: Claude · Daily \$1,0\d\d/ })).toBeVisible()
  await expect(page.getByRole('table').getByText('Claude · Daily')).toBeVisible()
  await expect(page.getByText('The Columnist · Daily recap · Fri 27 Nov')).toBeVisible()

  // The weekly track swaps the chart and the table.
  await page.getByRole('button', { name: 'Weekly', exact: true }).click()
  await expect(page.getByRole('table').getByText('Claude · Weekly')).toBeVisible()
  await expect(page.getByRole('table').getByText('Claude · Daily')).toHaveCount(0)
})

test('a glossary word opens its plain meaning in a popover, and Escape closes it', async ({ page }) => {
  await page.goto('/')
  // Measure once Overview has its data: content arriving above the word would move it after the popover is placed.
  await page.waitForLoadState('networkidle')
  const term = page.getByRole('button', { name: 'portfolio' })
  await term.click()
  await expect(term).toHaveAttribute('aria-expanded', 'true')
  const pop = page.getByRole('dialog', { name: 'portfolio' })
  await expect(pop).toContainText('Everything a Trader owns')
  // It sits just under the word, inside the screen.
  const [t, p] = [await term.boundingBox(), await pop.boundingBox()]
  expect(p && t && p.y > t.y && p.x >= 16).toBe(true)
  await page.keyboard.press('Escape')
  await expect(pop).toBeHidden()
  await expect(term).toHaveAttribute('aria-expanded', 'false')
})

test('a column head explains itself through its "?" without moving the table', async ({ page }) => {
  await page.goto('/standings')
  const table = page.getByRole('table')
  await expect(table).toBeVisible()
  // The web fonts swap in when they arrive and can change the table's height by a
  // pixel or two, so measure only once every font has loaded.
  await page.evaluate(() => document.fonts.ready)
  const before = await table.boundingBox()
  await page.getByRole('button', { name: 'What is worst drop?' }).click()
  await expect(page.getByRole('dialog', { name: 'Worst drop' })).toContainText('maximum drawdown')
  await page.evaluate(() => document.fonts.ready)
  expect(await table.boundingBox()).toEqual(before)
})

test('Standings rank a week with its badges', async ({ page }) => {
  await page.goto('/standings')
  await expect(page.getByRole('heading', { name: 'Week of 23–27 Nov' })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: /Worst drop/ })).toBeVisible()
  // Money in dollars beside the percentages: each Trader's value, and its cash with its share.
  await expect(page.getByRole('columnheader', { name: /Value/ })).toBeVisible()
  await expect(page.getByRole('columnheader', { name: /Trimmed \/ Rejected/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /Claude · Daily/ }).getByText(/^\$1,0\d\d\.\d\d$/)).toBeVisible()
  await expect(page.getByRole('list', { name: 'Badges' })).toBeVisible()
  await page.getByRole('button', { name: 'Since start' }).click()
  await expect(page.getByRole('heading', { name: 'Since the start, to Fri 27 Nov' })).toBeVisible()
})

test('Yesterday shows each Trader\'s orders with its reason, and steps back a day', async ({ page }) => {
  await page.goto('/yesterday')
  await expect(page.getByRole('heading', { name: 'Yesterday', level: 1 })).toBeVisible()
  await expect(page.getByTestId('trade-card')).toHaveCount(10) // the AI Traders and the two Coin Flips
  await expect(page.getByText('“Steady gains and a new phone launch; a core holding.”').first()).toBeVisible()
  await expect(page.getByText(/by the Compliance Desk/).first()).toBeVisible()

  await page.getByRole('link', { name: 'Previous trading day' }).click()
  await expect(page).toHaveURL('/days/2026-11-25')
  await expect(page.getByRole('heading', { name: 'Wed 25 Nov', level: 1 })).toBeVisible()
  await expect(page.getByTestId('trade-card')).toHaveCount(5)

  await page.getByRole('button', { name: 'GPT' }).click()
  await expect(page.getByTestId('trade-card')).toHaveCount(1)
})

test('History opens a day from a week card', async ({ page }) => {
  await page.goto('/history')
  await expect(page.getByTestId('week-card')).toHaveCount(1)
  await expect(page.getByText('Week 1 · 23–27 Nov')).toBeVisible()
  await page.getByRole('link', { name: /^Tue 24 Nov: \d+ trades$/ }).click()
  await expect(page).toHaveURL('/days/2026-11-24')
})

test('a Trader\'s page shows holdings, trades and its journal; Compare puts two side by side', async ({ page }) => {
  await page.goto('/standings')
  await page.getByRole('link', { name: 'Claude · Daily' }).click()
  await expect(page.getByRole('heading', { name: 'Claude · Daily', level: 1 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'What it holds' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'AAPL' })).toBeVisible()
  await expect(page.getByText('Day one. Bought AAPL and SPY').first()).toBeVisible()

  await page.goto('/compare')
  await expect(page.getByRole('columnheader', { name: 'Claude · Weekly' })).toBeVisible()
  await expect(page.getByRole('rowheader', { name: 'Since start' })).toBeVisible()
})

test('the Columnist lists recaps and the weekly report', async ({ page }) => {
  await page.goto('/columnist')
  await expect(page.getByTestId('column')).toHaveCount(5)
  await page.getByRole('button', { name: 'Weekly reports' }).click()
  await expect(page.getByTestId('column')).toHaveCount(1)
})

/**
 * Open a collapsed Settings section (sections remember being open, so only click a closed one).
 * @param {import('@playwright/test').Page} page
 * @param {string} title
 */
async function openSection(page, title) {
  const button = page.getByRole('button', { name: new RegExp(`^${title}`) })
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
}

test('the Trade Master screens: settings, costs and the briefing pack', async ({ page }) => {
  await page.goto('/admin/settings')
  await expect(page.getByTestId('experiment-state')).toHaveText('Running')
  await expect(page.getByRole('heading', { name: 'Running · Day 3', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  // The line-up is open to begin with; the other sections fold away.
  await expect(page.getByRole('button', { name: 'Retire' })).toHaveCount(10)
  await expect(page.getByRole('searchbox', { name: /Find a ticker/ })).toBeHidden()
  await openSection(page, 'Stock list')
  await page.getByRole('searchbox', { name: /Find a ticker/ }).fill('nv')
  await expect(page.getByText('Nvidia')).toBeVisible()
  await expect(page.getByText('Apple Inc.')).toHaveCount(0)

  await page.goto('/admin/costs')
  await expect(page.getByRole('heading', { name: 'By Trader' })).toBeVisible()

  await page.goto('/admin/briefing')
  await expect(page.getByRole('heading', { name: 'Headlines' })).toBeVisible()
  await expect(page.getByRole('cell', { name: /^SPY\b/ })).toBeVisible()
  // Every ticker is listed (no cut-off); the table scrolls inside its own box.
  const prices = page.getByRole('region', { name: 'Prices for every ticker' })
  const count = await prices.locator('tbody tr').count()
  await expect(page.getByText(`All ${count}, scroll to see them.`)).toBeVisible()
  expect(await prices.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto')
  // Each ticker carries its company name, and the search finds a name too.
  await expect(prices.getByRole('row', { name: /AAPL Apple Inc\./ })).toBeVisible()
  await page.getByRole('searchbox', { name: /Find a ticker or name/ }).fill('apple')
  await expect(prices.locator('tbody tr')).toHaveCount(1)
})

test('the last trading day can move to another trading day after today', async ({ page }) => {
  // A fixed calendar, so the dialog's dates don't depend on the day the test runs.
  const days = []
  for (let d = new Date('2026-10-06T12:00:00Z'); days.length < 70; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10))
  }
  await page.route('**/api/admin/status', async (route) => {
    const real = await (await route.fetch()).json()
    await route.fulfill({ json: { ...real, state: 'running', today: '2026-10-12', endDate: days[62], endDay: 63, totalDays: 63, paperPhaseDays: 63, tradingDays: days } })
  })
  /** @type {any} */
  let sent = null
  await page.route('**/api/admin/settings', (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    sent = route.request().postDataJSON()
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/admin/settings')
  await expect(page.getByTestId('end-line')).toHaveText("Last trading day Thu 31 Dec (day 63) · Change")
  await page.getByRole('button', { name: 'Change', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Change the last trading day' })
  await expect(dialog.getByRole('button', { name: 'Keep day 63' })).toBeVisible()

  await dialog.getByLabel('Last trading day').fill('2026-11-14')
  await expect(dialog.getByRole('alert')).toHaveText('Markets are closed on Sat 14 Nov. Pick a trading day.')
  await expect(dialog.getByRole('button', { name: 'Set the day' })).toHaveAttribute('aria-disabled', 'true')

  await dialog.getByRole('button', { name: '6 weeks' }).click()
  await expect(dialog.getByRole('status')).toHaveText('Day 30 · 6 weeks of trading · 25 trading days from today')
  await expect(dialog.getByText('From the next evening run, the Traders are told they have 25 trading days left.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Set Mon 16 Nov' }).click()
  await expect(page.getByText('Last trading day set to Mon 16 Nov (day 30)')).toBeVisible()
  expect(sent).toEqual({ endDate: '2026-11-16' })
})

test('a dry run shows each Trader\'s answer with its orders and verdicts', async ({ page }) => {
  const order = { side: 'buy', ticker: 'AAPL', amountMicro: 300_000_000, sellAll: 0, reason: 'Steady gains; a core holding.', verdict: 'trimmed', note: 'Cut to the 20% position cap.', approvedAmountMicro: 200_000_000 }
  const result = {
    packDate: '2026-11-24',
    results: [
      { traderId: 1, trader: 'Claude · Daily', ok: true, error: null, costMicro: 1, verdicts: [{}], marketView: 'Large caps drifted higher.', noTradesReason: null, orders: [order] },
      { traderId: 2, trader: 'Gemini · Weekly', ok: false, error: 'You exceeded your current quota.', costMicro: 0, verdicts: [], marketView: null, noTradesReason: null, orders: [] },
    ],
  }
  await page.route('**/api/admin/dry-run', (route) => route.fulfill({ json: { running: false, startedAt: '2026-11-24T21:57:46Z', finishedAt: '2026-11-24T22:00:00Z', result, error: null } }))
  await page.goto('/admin/settings')
  await expect(page.getByText(/Last dry run .* · 2 Traders · 2m 14s · \$0\.00/)).toBeVisible()
  await page.getByRole('button', { name: 'See result' }).click()
  await expect(page.getByText('You exceeded your current quota.')).toBeVisible()
  await page.getByText('answered with 1 order').click()
  await expect(page.getByText('Large caps drifted higher.')).toBeVisible()
  await expect(page.getByText('BUY AAPL $300.00')).toBeVisible()
  await expect(page.getByText('trimmed to fit the rules to $200.00')).toBeVisible()
  await expect(page.getByText('"Steady gains; a core holding."')).toBeVisible()
})

test('a visitor reads the Gallery once the Trade Master opens it, but not the Trade Master screens', async ({ page, browser, baseURL }) => {
  await page.goto('/admin/settings')
  await openSection(page, 'Rules and budget')
  await page.getByRole('checkbox', { name: /Open the Gallery/ }).check()
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(page.getByText('Settings saved.')).toBeVisible()

  const visitor = await browser.newPage({ baseURL })
  await visitor.goto('/yesterday')
  await expect(visitor.getByTestId('trade-card').first()).toBeVisible()
  await expect(visitor.getByText('TRADE MASTER')).toHaveCount(0)
  await expect(visitor.getByRole('link', { name: 'Settings' })).toHaveCount(0)
  await visitor.goto('/admin/costs')
  await expect(visitor).toHaveURL('/login')
  await visitor.close()

  // Close it again for the other tests.
  await page.reload()
  await openSection(page, 'Rules and budget')
  await page.getByRole('checkbox', { name: /Open the Gallery/ }).uncheck()
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(page.getByText('Settings saved.')).toBeVisible()
})

test('signing out while the Gallery is open lands on the home page, Trade Master screens hidden', async ({ page, browser, baseURL }) => {
  const context = await browser.newContext({ baseURL })
  await context.addCookies([{ name: 'mj_session', value: E2E_SIGN_OUT_TOKEN, url: String(baseURL), httpOnly: true, secure: true, sameSite: 'Strict' }])
  const cas = await context.newPage()
  // Open the Gallery and sign out in the same visit, as Cas did.
  await cas.goto('/admin/settings')
  await openSection(cas, 'Rules and budget')
  await cas.getByRole('checkbox', { name: /Open the Gallery/ }).check()
  await cas.getByRole('button', { name: 'Save settings' }).click()
  await expect(cas.getByText('Settings saved.')).toBeVisible()
  await cas.getByRole('button', { name: 'Sign out' }).click()

  await expect(cas).toHaveURL('/')
  await expect(cas.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(cas.getByText('TRADE MASTER', { exact: true })).toHaveCount(0)
  await expect(cas.getByRole('link', { name: 'Settings' })).toHaveCount(0)
  await cas.goto('/admin/settings')
  await expect(cas).toHaveURL('/login')
  await context.close()

  // Close it again for the other tests.
  await page.goto('/admin/settings')
  await openSection(page, 'Rules and budget')
  await page.getByRole('checkbox', { name: /Open the Gallery/ }).uncheck()
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(page.getByText('Settings saved.')).toBeVisible()
})

test('The cast explains who does what, with the live line-up linked to each Trader', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: 'Meet the cast' }).click()
  await expect(page).toHaveURL('/cast')
  await expect(page.getByRole('heading', { name: 'The cast', level: 1 })).toBeVisible()
  await expect(page.locator('#compliance-desk')).toContainText('When · after the Traders decide')
  // Three rows: The Traders, the daily cycle in order (Step 1 to 4), then the rest;
  // the cards in a row are the same height.
  await expect(page.locator('section[aria-labelledby="daily-cycle"] article h3')).toHaveText(['Floor Runner', 'Compliance Desk', 'Opening Bell', 'Market Columnist'])
  await expect(page.locator('#floor-runner')).toContainText('Step 1')
  for (const row of ['daily-cycle', 'around']) {
    const heights = await page.locator(`section[aria-labelledby="${row}"] article`).evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect().height))
    expect(new Set(heights).size).toBe(1)
  }
  // The icons are drawn as real SVG shapes, so they take up room on the page.
  const shape = await page.getByRole('main').locator('svg path').first().boundingBox()
  expect(shape?.width).toBeGreaterThan(0)
  // The Traders come in one group per track, each naming its conditions.
  await expect(page.locator('#traders h3')).toHaveText(['Daily track', 'Weekly track'])
  await expect(page.getByRole('region', { name: 'Weekly track' })).toContainText('Once a week · full briefing pack · no web search')
  await page.locator('#traders').getByRole('link', { name: /Claude · Daily/ }).click()
  await expect(page.getByRole('heading', { name: 'Claude · Daily', level: 1 })).toBeVisible()
})

test('the home page opens with the hero: live stats, the jury box and the market status', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Rival AIs. Same money, same news. Different trades.', level: 1 })).toBeVisible()
  // The ticker's numbers are live: active Traders, starting cash, the day and trades so far.
  await expect(page.getByTestId('hero-ticker')).toHaveText(/^> 8 AI Traders · \$1,000 each · Day 3 · \d+ trades so far$/)
  await expect(page.getByRole('img', { name: /^Daily Traders now: Claude \$1,0\d\d, GPT .*; The Index \$1,0\d\d$/ })).toBeVisible()
  // The seeded clock is past Friday's close, so the market is closed until Monday's open.
  await expect(page.getByRole('status').filter({ hasText: 'Market closed' })).toContainText(/opens \w{3} 09:30 NY|holiday/)
  // Closed is red and open is green, as Cas asked.
  await expect(page.getByRole('status').filter({ hasText: 'Market closed' })).toHaveClass(/text-bad/)
  await page.getByRole('button', { name: 'See who is ahead' }).click()
  await expect(page.getByRole('heading', { name: 'Who is ahead' })).toBeInViewport()
})

test('Settings lists every stock in a scrolling box, with short boxes for numbers', async ({ page }) => {
  await page.goto('/admin/settings')
  await openSection(page, 'Stock list')
  await openSection(page, 'Rules and budget')
  const list = page.getByRole('list', { name: 'Stocks and funds' })
  await expect(list.getByRole('listitem').first()).toBeVisible()
  // Every stock is listed (no cut-off); a long list scrolls inside its box.
  const count = await list.getByRole('listitem').count()
  await expect(page.getByText(`All ${count}, scroll to see them.`)).toBeVisible()
  expect(await list.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto')
  const budget = await page.getByRole('spinbutton', { name: /Monthly budget/ }).boundingBox()
  expect(budget?.width).toBeLessThan(200)
})

test('Retire and Add a Trader open dialogs, not browser pop-ups', async ({ page }) => {
  page.on('dialog', () => { throw new Error('A browser pop-up opened') })
  await page.goto('/admin/settings')
  await page.getByRole('button', { name: 'Retire' }).first().click()
  const retire = page.getByRole('dialog', { name: /^Retire / })
  await expect(retire).toContainText("at the next open")
  await expect(retire).toContainText("This can't be undone.")
  await expect(retire.getByRole('button', { name: /^Keep / })).toBeFocused()
  await retire.getByRole('button', { name: /^Keep / }).click()
  await expect(retire).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Retire' })).toHaveCount(10)

  await page.getByRole('button', { name: 'Add a Trader' }).click()
  const add = page.getByRole('dialog', { name: 'Add a Trader' })
  await expect(add.getByRole('button', { name: 'Add the Trader' })).toHaveAttribute('aria-disabled', 'true')
  await add.getByRole('button', { name: 'Add the Trader' }).click({ force: true })
  await expect(add.getByText(/fill (in|out) this field/i).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(add).toHaveCount(0)
})

test('the Overview clock shows New York and the reader\'s own time zone', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, timezoneId: 'Australia/Sydney' })
  await context.addCookies([{ name: 'mj_session', value: E2E_SESSION_TOKEN, url: String(baseURL), httpOnly: true, secure: true, sameSite: 'Strict' }])
  const page = await context.newPage()
  await page.goto('/')
  await expect(page.getByTestId('dateline')).toContainText(/NY \d\d:\d\d · AE[DS]T \d\d:\d\d/)
  await context.close()
})

test('Daylight keeps every Trader colour', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ui-mode', 'light'))
  await page.goto('/cast')
  const mark = page.locator('#traders a span[aria-hidden]').first()
  await expect(mark).toBeVisible()
  expect(await mark.evaluate((e) => getComputedStyle(e).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
})

test('the top bar links to the code on GitHub and switches the look with an icon', async ({ page }) => {
  await page.goto('/')
  const header = page.locator('header')
  const github = header.getByRole('link', { name: 'Source code on GitHub (opens in a new tab)' })
  await expect(github).toHaveAttribute('href', 'https://github.com/go4cas/market-jury')
  await expect(github).toHaveAttribute('target', '_blank')

  // Terminal shows a sun for switching to light; Daylight shows a moon for switching back.
  await header.getByRole('button', { name: 'Switch to light theme' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'light')
  await header.getByRole('button', { name: 'Switch to dark theme' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark')

  // Phones keep both in the top row, 44px square.
  await page.setViewportSize({ width: 360, height: 740 })
  const box = await github.boundingBox()
  expect(box?.width).toBe(44)
  expect(box?.height).toBe(44)
})

test('IBM Plex comes from this site, not Google Fonts', async ({ page, baseURL }) => {
  /** @type {string[]} */
  const fonts = []
  page.on('request', (r) => { if (r.resourceType() === 'font') fonts.push(r.url()) })
  await page.goto('/')
  // Each family and weight the design uses loads.
  const loaded = await page.evaluate(() => Promise.all(['Sans', 'Mono'].flatMap((f) => [400, 500, 600, 700].map((w) => document.fonts.load(`${w} 16px "IBM Plex ${f}"`, 'Aa1').then((faces) => faces.length)))))
  expect(loaded).toEqual(Array(8).fill(1))
  expect(fonts.length).toBeGreaterThan(0)
  expect(fonts.every((u) => u.startsWith(String(baseURL)))).toBe(true)
})

test('on a phone: Retire stays beside each Trader, cast names sit beside their icons, prices fit the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/admin/settings')
  const rows = page.locator('li', { has: page.getByRole('button', { name: 'Retire' }) })
  await expect(rows).toHaveCount(10)
  for (const row of await rows.all()) {
    const name = await row.locator('span').first().boundingBox()
    const button = await row.getByRole('button', { name: 'Retire' }).boundingBox()
    expect(button && name && button.x > name.x + 100 && button.y < name.y + name.height).toBe(true)
  }

  await page.goto('/cast')
  // The persona cards (The Traders card's h3s are its track groups, with no icon).
  for (const card of await page.locator('article:not(#traders)', { has: page.locator('h3') }).all()) {
    const icon = await card.locator('svg').first().boundingBox()
    const title = await card.locator('h3').boundingBox()
    expect(icon && title && Math.abs((icon.y + icon.height / 2) - (title.y + title.height / 2)) < 12).toBe(true)
  }

  await page.goto('/admin/briefing')
  await expect(page.getByText('Rose most')).toBeVisible()
  await expect(page.getByText('Fell most')).toBeVisible()
  const prices = page.getByRole('region', { name: 'Prices for every ticker' })
  // A phone shows Ticker, Close and Day only.
  await expect(prices.getByRole('columnheader')).toHaveText(['Ticker', 'Close', 'Day'])
  await expect(prices.locator('tbody tr').first()).toBeVisible()
  expect(await prices.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  await page.goto('/admin/costs')
  await expect(page.getByText('Monthly budget')).toBeVisible()
  await expect(page.getByRole('img', { name: /^\w+: \$\d+\.\d\d spent, \$\d+\.\d\d projected of \$25\.00 \(\d+%\)$/ })).toBeVisible()
  await expect(page.getByText('Warning at 90%')).toBeVisible()
})

test('on a phone the navigation sits behind a Menu button, never scrolling sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const menu = page.getByRole('button', { name: 'Open menu' })
  await expect(menu).toHaveAttribute('aria-expanded', 'false')
  await menu.click()
  const panel = page.locator('#main-menu')
  await expect(panel).toBeVisible()
  await expect(page.getByRole('button', { name: 'Close menu' })).toHaveAttribute('aria-expanded', 'true')
  for (const name of ['Overview', 'Standings', 'Yesterday', 'History', 'Columnist', 'Cast', 'Compare', 'Settings', 'Costs', 'Briefing pack']) {
    await expect(panel.getByRole('link', { name, exact: true })).toBeVisible()
  }
  await expect(panel.getByText('Trade Master', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Sign out' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  // Picking a page closes the menu and puts focus on the new page's heading.
  await panel.getByRole('link', { name: 'Cast', exact: true }).click()
  await expect(page).toHaveURL('/cast')
  await expect(panel).toBeHidden()
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused()

  // Esc closes it too.
  await page.getByRole('button', { name: 'Open menu' }).click()
  await expect(panel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()

  // Laptops keep the inline row and no Menu button.
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeHidden()
  await expect(page.locator('header nav').getByRole('link', { name: 'Standings' })).toBeVisible()
})

test('the header stays at the top while the page scrolls, on a laptop and a phone', async ({ page }) => {
  for (const size of [{ width: 1280, height: 600 }, { width: 390, height: 600 }]) {
    await page.setViewportSize(size)
    await page.goto('/cast')
    await expect(page.getByRole('heading', { name: 'Around the experiment' })).toBeVisible()
    await expect.poll(() => page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return window.scrollY })).toBeGreaterThan(100)
    expect((await page.locator('[data-app-header]').boundingBox())?.y).toBe(0)
  }
  // A phone keeps it to one compact row, even for the logged-in Trade Master.
  expect((await page.locator('[data-app-header]').boundingBox())?.height).toBeLessThanOrEqual(64)
  // A jump to a cast card lands below the header, not under it.
  await page.goto('/cast#opening-bell')
  const header = await page.locator('[data-app-header]').boundingBox()
  const card = await page.locator('#opening-bell').boundingBox()
  expect(card && header && card.y >= header.height).toBe(true)
  // On a phone the menu still drops from the header's bottom edge.
  await page.getByRole('button', { name: 'Open menu' }).click()
  const menu = await page.locator('#main-menu').boundingBox()
  expect(menu && header && Math.abs(menu.y - header.height) <= 1).toBe(true)
})

test('every footer links to a short note on where data goes', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: 'About this site' }).click()
  await expect(page).toHaveURL('/about')
  await expect(page.getByRole('heading', { name: 'Where data goes', level: 1 })).toBeVisible()
  await expect(page.getByText('There are no ads, no analytics and no tracking.')).toBeVisible()
  await expect(page.getByText('each copy is deleted after 30 days', { exact: false })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Changes to what the Traders see' })).toBeVisible()
  await expect(page.getByText('No changes since the experiment started on Mon 23 Nov')).toBeVisible()
})

test('signed out with the Gallery closed, the login page still links to the note on where data goes', async ({ browser, baseURL }) => {
  const visitor = await browser.newPage({ baseURL })
  await visitor.goto('/')
  await expect(visitor).toHaveURL('/login')
  await visitor.getByRole('link', { name: 'About this site' }).click()
  await expect(visitor).toHaveURL('/about')
  await expect(visitor.getByRole('heading', { name: 'Where data goes', level: 1 })).toBeVisible()
  await visitor.close()
})

test('robots.txt is a real file that keeps crawlers out of the Trade Master screens', async ({ request }) => {
  const res = await request.get('/robots.txt')
  expect(res.headers()['content-type']).toContain('text/plain')
  expect(await res.text()).toContain('Disallow: /admin')
})

test('Standings show dollars and fit a phone: four columns on Overview, two-line rows on the Standings page', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 })
  const noSidewaysScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  await page.goto('/')
  const box = page.getByRole('region', { name: 'Standings' }).getByRole('table')
  await expect(box.getByRole('columnheader')).toHaveText([/^#/, /^Trader/, /^Value/, /^Cash/])
  await expect(box.getByRole('row', { name: /Claude · Daily/ }).getByText(/^\$1,0\d\d\.\d\d/)).toBeVisible()
  expect(await noSidewaysScroll()).toBe(true)

  await page.goto('/standings')
  await expect(page.getByRole('columnheader', { name: /Worst drop/ })).toBeHidden()
  await expect(page.getByTestId('standings-summary').filter({ hasText: 'vs Index' }).first()).toContainText(/Cash \$[\d,]+ \(\d+%\) · vs Index [+−]?\d+\.\d% · Worst drop/)
  expect(await noSidewaysScroll()).toBe(true)
})
