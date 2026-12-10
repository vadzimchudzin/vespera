'use strict';
// Run through the isolated Electron lab (fresh Paper profile and loopback-only).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [lab, evidence] = process.argv.slice(2);
const { withDesktop } = require(path.resolve(lab, 'harness.cjs'));
const { installCandles } = require(path.resolve(lab, 'fixtures.cjs'));

withDesktop(async ({ app, page }) => {
  const capture = file => evidence && page.screenshot({ path: path.join(evidence, `${file}.png`) });
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const utcMidnight = Math.floor(Date.now() / 86400000) * 86400000;
  const feed = await installCandles(app, { seed: 350, boundary: utcMidnight });
  await page.evaluate(() => window.vespera.saveSettings({ locale: 'ru', timeframe: '1m', fastPeriod: 2, slowPeriod: 5, minCrossTicks: 0, minOpeningAtr: 0, maxSteps: 20 }));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'ru');
  const panel = page.locator('#panel');
  const close = page.locator('#panelClose');
  const settings = page.locator('[data-panel=settings]');
  const snapshot = () => page.evaluate(() => window.vespera.snapshot());
  const library = () => page.evaluate(() => window.vespera.listSetups());
  const status = () => page.evaluate(() => window.vespera.researchStatus());
  const setRange = (id, value) => page.locator(id).fill(String(value));
  const expectText = (id, text) => page.locator(id).getByText(text, { exact: false }).waitFor({ state: 'visible',timeout:4000 });
  async function expectCloseHit() {
    const rect = await close.boundingBox();
    assert(rect && rect.width >= 44 && rect.height >= 44, JSON.stringify(rect));
    const hits = await close.evaluate(el => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return [[left + 6, (top + bottom) / 2], [(left + right) / 2, top + 6], [right - 6, (top + bottom) / 2]]
        .every(([x, y]) => el.contains(document.elementFromPoint(x, y)));
    });
    assert(hits, 'an overlay intercepted the close target');
    await close.click({ position: { x: 6, y: Math.round(rect.height / 2) } });
    await panel.waitFor({ state: 'hidden' });
  }

  await settings.click();
  const originalLibrary = await library();
  assert.equal(await page.locator('#settingsSetupCard').getAttribute('open'), null);
  assert.equal(await page.locator('#opening').isVisible(), true);
  await page.locator('#settingsTab-stakes').click();
  await page.locator('#base').fill('3.25');
  await page.locator('#saveSet').click();
  await expectText('#groupSaveStatus', 'Именованная версия не создана');
  assert.equal(Number((await snapshot()).settings.baseUsd), 3.25);
  assert.deepEqual((await library()).setups, originalLibrary.setups);
  await capture('after-stakes-group-saved');
  await page.locator('#settingsDone').click();
  await panel.waitFor({ state: 'hidden' });
  await settings.click();
  await page.locator('#settingsTab-stakes').click();
  assert.equal(Number(await page.locator('#base').inputValue()), 3.25);
  await page.locator('#base').fill('-5');
  await page.locator('#saveSet').click();
  await page.locator('#groupSaveStatus.warn').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#base').inputValue(), '-5');
  assert.equal(Number((await snapshot()).settings.baseUsd), 3.25);
  await capture('after-invalid-group');
  await page.locator('#base').fill('2.50');
  await page.locator('#saveSet').click();
  await expectText('#groupSaveStatus', 'Именованная версия не создана');

  await page.locator('#settingsTab-strategy').click();
  await capture('after-settings-compact');
  await page.locator('#settingsSetupCard > summary').click();
  await page.locator('#setupNameInput').fill('QA paper exact');
  await page.locator('#setupSaveNewButton').click();
  await expectText('#setupStatusMessage', 'Сохранено как v1');
  let row = (await library()).setups.find(x => x.name === 'QA paper exact');
  assert.equal(row.versions.length, 1);
  assert.equal(Number(row.versions[0].settings.baseUsd), 2.50);
  assert.match(await page.locator('#setupActiveLabel').innerText(), /QA paper exact · v1/);
  await capture('after-named-version-saved');
  await setRange('#opening', 3);
  await page.locator('#saveSet').click();
  await expectText('#groupSaveStatus', 'Именованная версия не создана');
  await expectText('#setupActiveLabel', 'изменены вручную');
  assert.equal((await library()).setups.find(x => x.id === row.id).versions.length, 1);
  assert.equal(Number((await snapshot()).settings.minOpeningAtr), 0.15);
  await page.locator('#setupEditButton').click();
  const draftBase = page.locator('[data-setup-field=baseUsd]');
  await draftBase.fill('4.00');
  await page.locator('[data-setup-field=minOpeningAtr]').fill('0');
  page.once('dialog', dialog => dialog.dismiss());
  await close.click();
  assert.equal(await draftBase.inputValue(), '4.00');
  assert(await panel.isVisible());
  await capture('after-version-draft');
  await page.locator('#setupEditSave').click();
  await expectText('#setupStatusMessage', 'Сохранено как v2');
  row = (await library()).setups.find(x => x.id === row.id);
  assert.deepEqual(row.versions.map(x => [x.version, Number(x.settings.baseUsd)]), [[1, 2.5], [2, 4]]);
  assert.equal(Number((await snapshot()).settings.baseUsd), 2.50, 'saving an edited variant must not activate it');
  assert.equal((await snapshot()).activeSetup.version, 1);
  await expectCloseHit();
  await settings.click();
  await page.locator('#settingsSetupCard > summary').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#setupVersionSelect option')].some(x => x.textContent.includes('QA paper exact · v2')));
  await expectCloseHit();

  for (const kind of ['stats', 'journal', 'research', 'ai']) {
    await page.locator(`[data-panel=${kind}]`).click();
    await expectCloseHit();
  }
  for (const kind of ['api', 'deposit', 'theme', 'language']) {
    await page.locator('#btnMenu').click();
    await page.locator(`.row[data-open=${kind}]`).click();
    await expectCloseHit();
  }
  await page.locator('#btnMenu').click();
  await page.locator('#sheetClose').click();
  await page.locator('#sheet').waitFor({ state: 'hidden' });
  await settings.click();
  await page.locator('#backdrop').click({ position: {x: 8, y: 8} });
  await panel.waitFor({ state: 'hidden' });
  assert.equal((await snapshot()).running, false);
  await settings.click();
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });

  await page.locator('[data-panel=ai]').click();
  await page.locator('#aiOpenResearch').scrollIntoViewIfNeeded();
  await capture('after-ai-open-research-control');
  await page.locator('#aiOpenResearch').click();
  await page.locator('[data-panel=research].on').waitFor();
  await page.locator('#researchBacktestSetup option').first().waitFor({ state: 'attached' });
  await page.locator('#researchBacktestSetup').selectOption(`${row.id}\u00001`);
  const v1 = page.getByRole('checkbox', { name: 'QA paper exact · v1' });
  const v2 = page.getByRole('checkbox', { name: 'QA paper exact · v2' });
  await v1.check(); await v2.check();
  assert.equal(await page.locator('#researchPaperSetups input:checked').count(), 2);
  await v1.uncheck();
  assert.equal(await v2.isChecked(), true);
  await v1.check();
  await capture('after-ai-link-paper-selection');
  await page.locator('#researchBacktestButton').click();
  await expectText('#researchBacktestMessage', 'Бэктест завершён');
  const replay = (await status()).runs.find(x => x.mode === 'backtest');
  assert.equal(replay.setup.id, row.id);
  assert.equal(replay.setup.version, 1);
  assert(replay.stats.count > 0);
  const dayEnd = utcMidnight;
  const lastHistoryDate = new Date(dayEnd - 1).toISOString().slice(0, 10);
  await page.locator('#researchFrom').fill(lastHistoryDate);
  await page.locator('#researchTo').fill(lastHistoryDate);
  await page.locator('#researchBacktestButton').click();
  await expectText('#researchBacktestMessage', 'Бэктест завершён');
  const dated = (await status()).runs.filter(x => x.mode === 'backtest').at(-1);
  assert.equal(dated.period.bars, 350);
  assert.equal(dated.period.toTs, dayEnd - 1); // Includes the 23:59–23:59:59.999 UTC candle.
  await capture('after-backtest-end-date');
  assert.equal((await snapshot()).mode, "paper");
  await page.evaluate(() => window.vespera.start());
  await page.locator('#researchStartingBalance').fill('812');
  await page.locator('#researchPaperButton').click();
  await expectText('#researchPaperMessage', 'Paper-запуски начаты');
  let delivery;
  for (let attempt = 0; attempt < 45; attempt += 1) {
    delivery = await feed.publish(1);
    await new Promise(resolve => setTimeout(resolve, 200));
    const rows = (await status()).runs.filter(x => x.mode === 'paper');
    if (rows.length === 2 && rows.every(x => x.stats.count > 0)) break;
  }
  const research = await status();
  const books = research.runs.filter(x => x.mode === 'paper');
  assert.deepEqual(books.map(x => [x.setup.id, x.setup.version, Number(x.setup.settings.baseUsd)]), [[row.id, 1, 2.5], [row.id, 2, 4]]);
  assert.equal(research.streams.length, 1);
  assert.equal(replay.startingBalance, '1000.00');
  assert(books.every(book => book.startingBalance === '812.00'));
  assert.equal(await page.locator('#researchPeriod').inputValue(), 'day');
  assert(books.every(book => book.stats.count > 0), JSON.stringify({delivery,books:books.map(x=>[x.status,x.error,x.period,x.stats.count])}));
  await page.waitForFunction(() => [...document.querySelectorAll('#researchReport tbody tr')]
    .filter(row => row.querySelector('td small')?.textContent.includes('Пейпер'))
    .filter(row => Number(row.cells[1].textContent) > 0).length === 2);
  await expectText('#researchReport', 'Пейпер · v1');
  await expectText('#researchReport', 'Пейпер · v2');
  await page.locator('#researchReport').scrollIntoViewIfNeeded();
  await capture('after-paper-day-report');
  await page.locator('#researchRuns').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('#researchRuns').textContent.includes('QA paper exact'));
  await capture('after-research-runs');
  await expectCloseHit();

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 720));
  await page.waitForFunction(() => innerWidth <= 1100 && innerHeight <= 720);
  await settings.click();
  const start = await close.boundingBox();
  await page.locator('#panelBody').evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.deepEqual(await close.boundingBox(), start);
  await capture('after-settings-small-scrolled');
  await expectCloseHit();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ groupBaseReadback: 3.25, versions: row.versions.map(x => [x.version, x.settings.baseUsd]), backtest: replay.stats, paper: books.map(x => x.stats), delivery }));
}).catch(error => { console.error(error); process.exitCode = 1; });
