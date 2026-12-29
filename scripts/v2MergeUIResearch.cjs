'use strict';
const assert = require('node:assert/strict');
const { withDesktop } = require('./v2MergeUIHarness.cjs');
const { installCandles, withOllamaFixture } = require('./v2MergeUIFixtures.cjs');
const evidence = process.argv[4] || require('node:path').join(__dirname, '../out/v2-merge-evidence');
require('node:fs').mkdirSync(evidence, { recursive: true });
const pic=(page,n)=>page.screenshot({path:`${evidence}/${n}.png`});
withDesktop(async ({ app,page }) => {
 const feed = await installCandles(app);
 // The isolated runner has no real model files and can fall below both
 // hardware gates. Stub that gate only; all HTTP/IPC/workflow remains real.
 await app.evaluate(({ app }) => {
  const { AIAdvisor } = process.mainModule.require(`${app.getAppPath()}/src/main/aiAdvisor.js`);
  const original = AIAdvisor.prototype.localHardware;
  AIAdvisor.prototype.localHardware = function () {
   const hardware = original.call(this);
   return { ...hardware,
    memoryBytes: Math.max(hardware.memoryBytes, hardware.requirements.memoryBytes),
    availableDiskBytes: Math.max(hardware.availableDiskBytes ?? 0, hardware.requirements.availableDiskBytes),
    eligible: true,
   };
  };
 });
 const seed=await page.evaluate(async()=>{
  const v=window.vespera;
  const defaults=(await v.saveSetup({name:'Chosen setup'})).setup;
  const settings={...defaults.settings,fastPeriod:2,slowPeriod:5,minCrossTicks:0, sizingMode:'fixed', fixedStakes:[1.75,2.5,3.25],baseUsd:'1.75',maxSteps:3,maxStakeUsd:3.25,maxSeriesLossUsd:5.5,dailyLossLimitUsd:12.5,maxEntryPrice:0.95};
  const base=(await v.saveSetup({name:'Chosen setup',id:defaults.id,settings,activate:false})).setup;
  const newer=(await v.saveSetup({name:'Chosen setup',id:defaults.id,settings:{...settings,fastPeriod:3,fixedStakes:[1.75,4,7],maxStakeUsd:7,maxSeriesLossUsd:20},activate:false})).setup;
  return { defaults,base,newer };
 });
 assert.equal(seed.base.version,2); assert.equal(seed.newer.version,3);
 const el=id=>page.locator('#'+id);
 await page.locator('[data-panel=ai]').click();
 await el('aiSetupVersion').selectOption({label:'Chosen setup · v2'});
 // Baseline with selected OpenRouter, no credential and no external requests.
 await el('aiEnabled').check(); await el('aiSaveButton').click();
 await page.waitForFunction(()=>document.querySelector('#aiStatusMessage').textContent.includes('saved'));
 await el('aiRequestButton').click();
 await page.waitForFunction(()=>document.querySelector('#aiStatusMessage').textContent==='Enter and save an OpenRouter API key before requesting advice.' && !document.querySelector('#aiRequestButton').disabled);
 await pic(page,'missing-key');
 await withOllamaFixture(async ({model,url})=>{
  await el('aiProvider').selectOption('local'); await el('aiModel').fill(model); await el('aiLocalUrl').fill(url);
  await el('aiDailyBudget').fill('0.18'); await el('aiRequestBudget').fill('0.06'); await el('aiMaxTokens').fill('180'); await el('aiTimeout').fill('2');
  await el('aiSaveButton').click(); await page.waitForFunction(()=>document.querySelector('#aiStatusMessage').textContent.includes('saved'));
  const config=(await page.evaluate(()=>window.vespera.aiStatus())).config;
  assert.deepEqual(config,{provider:'local',model,enabled:true,dailyBudgetUsd:0.18,maxRequestUsd:0.06,maxTokens:180,timeoutMs:2000,localUrl:url});
  await el('panelClose').click(); await page.locator('[data-panel=ai]').click({timeout:3000});
  await page.waitForFunction(()=>document.querySelector('#aiModel')?.value==='qwen2.5:1.5b');
  assert.equal(await el('aiTimeout').inputValue(),'2');
  assert.equal(await el('aiRequestBudget').inputValue(),'0.06');
  assert.equal(await el('aiModelSelect').locator('option').count(),1);
  await el('aiLoadModelsButton').click(); await page.waitForFunction(m=>document.querySelector('#aiModelSelect').value===m,model);
  await pic(page,'models');
  await el('aiSetupVersion').selectOption({label:'Chosen setup · v2'});
  await el('aiRequestButton').click();
  try {
   await page.getByText('Deterministic local provider fixture.',{exact:true}).waitFor({ timeout: 8000 });
  } catch (error) {
   await pic(page, 'ai-request-failure');
   console.error('UI status:', await el('aiStatusMessage').innerText());
   throw error;
  }
  const advice=(await page.evaluate(()=>window.vespera.aiStatus())).recommendations[0];
  assert.deepEqual(advice.setupRef,{id:seed.base.id,version:2});
  await page.getByText('Deterministic local provider fixture.',{exact:true}).scrollIntoViewIfNeeded(); console.log('Recommendation details:',await page.getByText('Deterministic local provider fixture.',{exact:true}).evaluate(e=>e.parentElement.innerText));
  await pic(page,'recommendation');
  await el('aiCandidateName').fill('Controlled candidate');
  page.once('dialog',d=>d.accept());
  await page.getByRole('button',{name:'Create candidate setup'}).click();
  await page.getByText(/Recommendation · candidate_created/).waitFor();
  const ref=(await page.evaluate(()=>window.vespera.aiStatus())).recommendations[0].candidateSetup;
  const library=await page.evaluate(()=>window.vespera.listSetups());
  const group=library.setups.find(x=>x.id===seed.base.id);
  const candidate=library.setups.find(x=>x.id===ref.id).versions[0];
  assert.equal(ref.version,1); assert.notEqual(ref.id,seed.base.id);
  assert.equal(library.activeSetup.version,1);
  assert.equal(library.activeSetup.id,seed.defaults.id);
  assert.deepEqual(group.versions.map(x=>x.fingerprint),[seed.defaults.fingerprint,seed.base.fingerprint,seed.newer.fingerprint]);
  assert.deepEqual(candidate.settings,{...seed.base.settings,maType:'EMA'});
  assert.equal(candidate.signalTimeframe,seed.base.signalTimeframe); assert.equal(candidate.marketTimeframe,seed.base.marketTimeframe);
  await el('aiStartingBalance').fill('712.34');
  await page.getByRole('button',{name:'Backtest candidate'}).click();
  await page.waitForFunction(async()=> (await window.vespera.researchStatus()).runs.length===2);
  await el('aiOpenResearch').click();
  await el('researchBacktestSetup').waitFor({state:'visible',timeout:5000}); console.log('AI shortcut opened lab');
  await el('researchBacktestSetup').selectOption({label:'Controlled candidate · v1'});
  await el('researchStartingBalance').fill('321.45');
  await el('researchSampleSize').fill('200');
  await el('researchBacktestButton').click();
  await page.waitForFunction(async()=> (await window.vespera.researchStatus()).runs.length===3);
  // Replay an identical candidate against the same candles with a tighter
  // loss budget. Its $1.75 first stake plus fee cannot fit a $1 budget.
  const capped = await page.evaluate(async source => (await window.vespera.saveSetup({
   name: 'Series budget $1', activate: false,
   settings: { ...source.settings, maxSeriesLossUsd: 1 },
  })).setup, candidate);
  await el('panelClose').click();
  await page.locator('[data-panel=research]').click();
  await el('researchBacktestSetup').selectOption({label:'Series budget $1 · v1'});
  await el('researchStartingBalance').fill('321.45');
  await el('researchSampleSize').fill('200');
  await el('researchBacktestButton').click();
  await page.waitForFunction(async()=> (await window.vespera.researchStatus()).runs.length===4);
  await el('researchPaperSetups').getByRole('checkbox',{name:'Chosen setup · v2',exact:true}).check(); await el('researchPaperSetups').getByRole('checkbox',{name:'Controlled candidate · v1',exact:true}).check();
  await el('researchPaperButton').click();
  await page.waitForFunction(async()=> (await window.vespera.researchStatus()).runs.filter(x=>x.mode==='paper').length===2);
  const delivered=await feed.publish(80);
  await page.waitForFunction(async()=> (await window.vespera.researchStatus()).runs.filter(x=>x.mode==='paper'&&x.stats.count>0).length===2, null, {timeout:15000});
  const report=await page.evaluate(()=>window.vespera.researchStatus());
  for(const run of report.runs) {
   const expected=run.setup.id===capped.id ? capped : run.setup.id===seed.base.id ? seed.base : candidate;
   assert.equal(run.setup.fingerprint,expected.fingerprint);
   assert.equal(run.setup.version,expected.version);
   assert.deepEqual(run.setup.settings,expected.settings);
   assert.ok(["712.34","321.45"].includes(run.startingBalance));
   if(run.mode==='paper') assert.equal(run.startingBalance,'321.45');
   for (const trade of run.trades) {
    const stake = Number(trade.sizeUsd), fee = Number(trade.feeUsd);
    assert.ok(expected.settings.fixedStakes.some(configured => stake === configured));
    assert.ok(stake <= expected.settings.maxStakeUsd);
    assert.ok(fee > 0);
    const net = stake * (trade.status === 'win' ? 1 / Number(trade.entryPrice) - 1 : -1) - fee;
    assert.ok(Math.abs(Number(trade.pnl) - net) < 0.011);
   }
  }
  const uncappedLab = report.runs.find(r => r.setup.id === candidate.id && r.startingBalance === '321.45' && r.mode === 'backtest');
  const cappedLab = report.runs.find(r => r.setup.id === capped.id);
  assert.equal(cappedLab.datasetHash, uncappedLab.datasetHash);
  assert.ok(uncappedLab.stats.count > 0);
  assert.equal(cappedLab.stats.count, 0);
  const aiRuns=report.runs.filter(r=>r.startingBalance==='712.34');
  assert.equal(aiRuns.length,2); assert.equal(aiRuns[0].datasetHash,aiRuns[1].datasetHash);
  await pic(page,'lab');
  const picker = el('researchJournalRun');
  for (const mode of ['backtest', 'paper']) {
   const run = report.runs.find(r => r.mode === mode && r.trades.some(trade => Number(trade.feeUsd) > 0));
   assert.ok(run, `${mode} must report at least one fee-bearing trade`);
   await picker.selectOption(run.id);
   const journal = el('researchJournal');
   assert.equal(await journal.locator('.research-journal-mode').evaluate((e, mode) => e.classList.contains(mode), run.mode), true);
   assert.ok((await journal.locator('.research-journal-identity').innerText()).includes(run.id));
   const rows = await journal.locator('tbody tr').count();
   assert.ok(rows > 0, `${mode} journal must render trades`);
   await journal.scrollIntoViewIfNeeded();
   await pic(page,`${mode}-journal`);
  }
  await el('panelClose').click();
  await page.reload();
  await page.waitForFunction(async () => {
   const snap = await window.vespera.snapshot();
   const times = new Set(snap.bars.map(bar => bar.time ?? Math.floor(bar.openTs / 1000)));
   return snap.paperChartEntries.some(entry => entry.runId && times.has(entry.time));
  }, null, { timeout: 12000 });
  await pic(page, 'paper-chart');
  const blueChartPoints = () => page.locator('#chart').evaluate(chart => {
   const matches = [];
   for (const layer of chart.querySelectorAll('canvas')) {
    const box = layer.getBoundingClientRect();
    const pixels = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height).data;
    for (let y = 1; y < layer.height - 1; y++) for (let x = 1; x < layer.width - 1; x++) {
     const i = 4 * (y * layer.width + x);
     // The chart's theme token for blue Paper arrows; no test marker is injected.
     if (pixels[i] === 75 && pixels[i+1] === 158 && pixels[i+2] === 255 && pixels[i+3] === 255) {
      matches.push([box.x + x * box.width / layer.width, box.y + y * box.height / layer.height]);
     }
    }
   }
   return matches;
  });
  const points = await blueChartPoints();
  assert.ok(points.length > 0, 'Paper marker pixels should be rendered in blue');
  const note = page.locator('.paper-chart-note');
  for (const [x,y] of points) {
   await page.mouse.move(x,y);
   if (await note.isVisible()) break;
  }
  await note.waitFor({ timeout: 2000 });
  const hovered = await note.innerText();
  assert.match(hovered, /Paper Lab · (UP|DOWN)/);
  assert.match(hovered, /(Chosen setup · v2|Controlled candidate · v1)/);
  assert.match(hovered, /Run net P&L/);
  await pic(page, 'paper-chart-hover');
  await page.locator('[data-panel=settings]').click();
  await el('settingsTab-interface').click();
  await el('showPaperTrades').uncheck();
  await el('panelClose').click();
  await note.waitFor({ state: 'hidden' });
  const remaining = await blueChartPoints();
  assert.ok(remaining.length < points.length, 'Switching Paper entries off must remove their blue pixels');
  await pic(page, 'paper-chart-hidden');
  console.log(JSON.stringify({provider:'Controlled local HTTP fixture, not real Ollama/OpenRouter',delivered,runs:report.runs.map(x=>({mode:x.mode,version:x.setup.version,name:x.setup.name,startingBalance:x.startingBalance,period:x.period,stats:x.stats}))},null,2));
 });
}).catch(e=>{console.error(e);process.exitCode=1;});
