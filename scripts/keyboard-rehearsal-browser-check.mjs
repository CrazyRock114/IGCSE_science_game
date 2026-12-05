import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = new URL(process.argv[2] || 'http://127.0.0.1:4194');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Use an isolated local preview');
assert.equal(origin.href, origin.origin + '/', 'Start at the preview home page');

const viewport = { width: 390, height: 844 };
const rehearsedObjectives = ['B6.1/4', 'P1.2/6', 'P1.2/7', 'C12.2/1', 'C12.2/2'];
const rehearsedMissions = ['B19.1', 'C10.1', 'P4.2.5'];
const history = [];
let page;

function note(action, detail) {
  history.push({ action, detail });
}

async function key(name) {
  note('key', name);
  await page.keyboard.press(name);
}

async function visible(selector) {
  await page.locator(selector).first().waitFor({ state: 'visible' });
}

async function expectText(selector, pattern) {
  await visible(selector);
  const content = (await page.locator(selector).first().innerText()).trim();
  assert.match(content, pattern, selector);
  return content;
}

async function focusIs(selector) {
  return page.evaluate(target => document.querySelector(target) === document.activeElement, selector);
}

// Move focus with browser input. Selector reads only tell us when we arrive.
async function tabTo(selector) {
  await visible(selector);
  note('tab to', selector);
  for (let i = 0; i < 100; i += 1) {
    if (await focusIs(selector)) return;
    await key('Tab');
  }
  assert.fail('Tab could not reach ' + selector);
}

async function activate(selector) {
  await tabTo(selector);
  const checkbox = await page.locator(selector).first().evaluate(node => node.matches('input[type="checkbox"]'));
  await key(checkbox ? 'Space' : 'Enter');
}

async function enter(selector, value) {
  await tabTo(selector);
  await key('ControlOrMeta+a');
  note('type', value);
  await page.keyboard.type(String(value));
}

// Chromium's native select typeahead cycles options starting with a repeated
// first character. Re-find focus after changes because some workbenches redraw.
async function select(selector, value) {
  const target = String(value);
  const locator = page.locator(selector);
  if (await locator.inputValue() === target) return;
  const options = await locator.evaluate(node => Array.from(node.options, option => ({
    value: option.value,
    label: option.label.trim()
  })));
  const index = options.findIndex(option => option.value === target);
  assert.notEqual(index, -1, selector + ' option ' + target);
  const initial = options[index].label[0].toLowerCase();
  assert.match(initial, /^[a-z0-9]$/, selector + ' option has no keyboard-searchable prefix');
  for (let i = 0; i < options.length + 1; i += 1) {
    await tabTo(selector);
    await key(initial);
    if (await locator.inputValue() === target) return;
  }
  assert.fail('Native select did not reach ' + options[index].label + ' in ' + selector +
    ' (current value ' + await locator.inputValue() + ')');
}

async function setRange(selector, value) {
  await tabTo(selector);
  const range = page.locator(selector);
  const { min, max, step } = await range.evaluate(node => ({
    min: Number(node.min), max: Number(node.max), step: Number(node.step)
  }));
  const fromStart = Math.round((value - min) / step);
  const fromEnd = Math.round((max - value) / step);
  const start = fromStart <= fromEnd;
  await key(start ? 'Home' : 'End');
  for (let i = 0; i < Math.min(fromStart, fromEnd); i += 1) {
    await key(start ? 'ArrowRight' : 'ArrowLeft');
  }
  assert.ok(Math.abs(Number(await range.inputValue()) - value) < 1e-8, selector + ' did not reach ' + value);
}

async function openObjective(id) {
  await activate('header a[href="#journal"]');
  await enter('input[placeholder="Search objectives"]', id);
  await activate('a.objective-launch[href="#objective/' + id + '"]');
  await visible('[data-objective="' + id + '"]');
  await visible('#objective-viewer[data-scene-state="unavailable"]');
  await expectText('#objective-model-message', /3D workbench needs WebGL 2/);
  assert.equal(await page.locator('#practical-mode').inputValue(), 'guided');
  await layout();
}

async function xp() {
  const value = await page.locator('header .rank span').innerText();
  assert.match(value, /^\d+ XP$/);
  return Number.parseInt(value, 10);
}

async function layout() {
  const measured = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    contentWidth: document.documentElement.scrollWidth
  }));
  assert.deepEqual({ width: measured.width, height: measured.height }, viewport);
  assert.ok(measured.contentWidth <= measured.width, 'Horizontal overflow: ' + JSON.stringify(measured));
  return measured;
}

async function snapshot() {
  const progress = await page.evaluate(async ({ objectives, missions }) => {
    const { readProgress } = await import('/progress-store.js');
    const state = readProgress(localStorage);
    return {
      objectives: objectives.filter(id => state.objectiveProgress[id]?.done),
      missions: missions.filter(id => state.done[id]),
      reservoirApproved: state.capstone
    };
  }, { objectives: rehearsedObjectives, missions: rehearsedMissions });
  return { xp: await xp(), ...progress };
}

async function reload() {
  // Reload the existing page to verify saved state, without replacing its profile.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await visible('header .rank span');
}

async function station(name, check) {
  const startingState = await snapshot();
  const start = performance.now();
  await check();
  const beforeReload = await snapshot();
  const measured = await layout();
  await reload();
  const afterReload = await snapshot();
  assert.deepEqual(afterReload, beforeReload, name + ' state after refresh');
  await layout();
  console.log(JSON.stringify({
    station: name,
    result: 'pass',
    seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
    layout: measured,
    startingState,
    beforeReload,
    afterReload
  }));
}

async function motion() {
  for (const [id, gradient, unit, area] of [
    ['P1.2/6', '2.5', 'm/s', null],
    ['P1.2/7', '0.50', 'm/s²', '8']
  ]) {
    await openObjective(id);
    const start = await xp();
    await expectText('table.practical-table', /Plotted readings from the cart sensors/);
    await expectText('table.practical-table', area ? /B\s+2\s+1[\s\S]*D\s+6\s+3/ : /B\s+1\s+4\.5[\s\S]*D\s+3\s+9\.5/);
    await select('#motion-point-a', 'B');
    await select('#motion-point-b', 'B');
    await enter('#motion-gradient', gradient);
    await select('#motion-gradient-unit', unit);
    if (area) {
      await enter('#motion-distance', area);
      await select('#motion-distance-unit', 'm');
    }
    await activate('#motion-submit');
    await expectText('#motion-feedback', /points at different times/i);
    assert.equal(await xp(), start);
    await select('#motion-point-b', 'D');
    await activate('#motion-submit');
    await expectText('#motion-feedback', /Calculations verified/);
    await expectText('#practical-completion', /Objective complete/);
    assert.equal(await xp(), start + 20);
    // A valid repeated submission keeps the original reward.
    await activate('#motion-submit');
    assert.equal(await xp(), start + 20);
  }
}

async function readBurette(initial, final, drops) {
  await activate('#titration-bulk');
  for (let i = 0; i < drops; i += 1) {
    await activate('#titration-drop');
  }
  await activate('#titration-swirl');
  await enter('#titration-initial', initial);
  await enter('#titration-final', final);
  await activate('#titration-record');
}

async function titration() {
  await openObjective('C12.2/1');
  const start = await xp();
  await activate('#titration-prepare');
  await expectText('#titration-setup-feedback', /fixed, accurate aliquot/);
  assert.equal(await xp(), start);
  for (const [i, apparatus] of ['Volumetric pipette', 'Burette', 'Phenolphthalein'].entries()) {
    await select('#titration-kit-' + i, apparatus);
  }
  await activate('#titration-prepare');
  await expectText('.titration-scales', /0\.30.*0\.40 mL/s);
  await readBurette('0.35', '25.40', 3);
  await expectText('.titration-scales', /On the 25\.40 mL mark/);
  await expectText('.titration-appearance', /pale pink tint stays/);
  await expectText('#titration-reading-feedback', /25\.05 mL/);
  assert.equal(await xp(), start + 20);

  await openObjective('C12.2/2');
  for (const [i, [initial, final, drops]] of [
    ['0.10', '25.50', 1], ['0.35', '25.40', 3], ['0.85', '26.10', 3],
    ['0.45', '25.80', 0], ['2.15', '27.95', 3]
  ].entries()) {
    await select('#titration-trial', i);
    await readBurette(initial, final, drops);
    await expectText('#titration-reading-feedback', /recorded/i);
  }
  const trialOne = 'tr:has(#titration-use-1)';
  await expectText(trialOne, /Pale pink\s+0\.35\s+25\.40\s+25\.05/);
  await activate('#titration-use-0');
  await activate('#titration-use-1');
  await activate('#titration-use-2');
  await enter('#titration-mean', '25.15');
  await activate('#titration-submit');
  await expectText('#titration-feedback', /Exclude the rough run/);
  assert.equal(await xp(), start + 20);

  await activate('#titration-use-0');
  await activate('#titration-submit');
  await expectText('#titration-feedback', /mean titre is 25\.15 mL/);
  await expectText('#practical-completion', /Objective complete/);
  assert.equal(await xp(), start + 40);
  await reload();
  await expectText('#titration-feedback', /mean titre is 25\.15 mL/);
  await expectText(trialOne, /Pale pink\s+0\.35\s+25\.40\s+25\.05/);
  assert.equal(await page.locator('#titration-use-1').isChecked(), true);
  assert.equal(await page.locator('#titration-use-2').isChecked(), true);
  assert.equal(await page.locator('#titration-mean').inputValue(), '25.15');
  await activate('#titration-submit');
  assert.equal(await xp(), start + 40);
}

async function greenhouse() {
  const initialXp = await xp();
  await openObjective('B6.1/4');
  const record = async (colour) => {
    await activate('#photo-run');
    await expectText('#photo-result', new RegExp(colour, 'i'));
    await activate('#photo-record');
  };
  const compare = async (second) => {
    await select('#photo-first', '7');
    await select('#photo-second', second);
    await select('#photo-conclusion', 'first');
    await activate('#photo-submit');
  };
  const observations = () => page.locator('#photo-observations tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].slice(1).map(cell => cell.textContent.trim())));
  const expectedObservations = [
    ['Lit · Green tissue · Normal air', 'Blue-black'],
    ['Covered · Pale tissue · Normal air', 'Yellow-brown'],
    ['Covered · Green tissue · Normal air', 'Yellow-brown'],
    ['Lit · Pale tissue · Normal air', 'Yellow-brown'],
    ['Lit · Green tissue · CO₂ removed', 'Yellow-brown']
  ];

  await select('#photo-variable', 'light');
  await record('Blue-black');
  await select('#photo-light', '0');
  await select('#photo-chlorophyll', '0');
  await record('Yellow-brown');
  await compare('4');
  await expectText('#photo-feedback', /differ in light and chlorophyll/i);
  await expectText('#photo-verified', /0 of 3/);
  assert.equal(await xp(), initialXp);

  await select('#photo-chlorophyll', '1');
  await record('Yellow-brown');
  await compare('6');
  await expectText('#photo-feedback', /Only light changed/);
  await expectText('#photo-verified', /1 of 3/);

  await select('#photo-variable', 'chlorophyll');
  await select('#photo-light', '1');
  await select('#photo-chlorophyll', '0');
  await record('Yellow-brown');
  await compare('5');
  await expectText('#photo-feedback', /Only chlorophyll changed/);
  await expectText('#photo-verified', /2 of 3/);

  await select('#photo-variable', 'carbonDioxide');
  await select('#photo-chlorophyll', '1');
  await select('#photo-carbonDioxide', '0');
  await record('Yellow-brown');
  await compare('3');
  await expectText('#photo-verified', /3 of 3/);
  await expectText('#practical-completion', /Objective complete/);
  assert.deepEqual(await observations(), expectedObservations);
  assert.equal(await xp(), initialXp + 20);

  await reload();
  await expectText('#photo-verified', /3 of 3/);
  await expectText('#practical-completion', /Objective complete/);
  assert.deepEqual(await observations(), expectedObservations);
  assert.equal(await xp(), initialXp + 20);
  await activate('#photo-submit');
  assert.equal(await xp(), initialXp + 20);
}

async function reservoir() {
  const initialXp = await xp();
  const missions = [
    ['B19.1', /Keep the stream clear after rain/, 1, [[0, 240], [100, 31]]],
    ['C10.1', /Clear the water supply/, 0, [[0, 48], [40, 2]]],
    ['P4.2.5', /Budget the treatment pump/, 1, [[3, 0.75], [4, 1]]]
  ];
  const submit = '#recovery button[type="submit"]';
  const readings = id => missions.find(mission => mission[0] === id)[3];
  const ref = (id, index) => JSON.stringify([id, ...readings(id)[index]]);

  await activate('#navigation a[href="#connections"]');
  await expectText('.capstone h2', /Restore the reservoir/);
  for (const [index, [id, title, answer, readings]] of missions.entries()) {
    assert.equal(await page.locator('.capstone a[href="#capstone"]').count(), 0);
    const missionLink = `.capstone-evidence a[href="#lab/${id}"]`;
    await expectText(missionLink, title);
    await activate(missionLink);
    await expectText('.lab-heading h1', title);
    for (const [setting] of readings) {
      await setRange('#condition', setting);
      await activate('#record');
    }
    const displayedRows = await page.locator('#readings tbody tr').evaluateAll(rows =>
      rows.map(row => [...row.cells].map(cell => Number(cell.textContent.trim()))));
    assert.deepEqual(displayedRows, readings);
    await activate(`.choice[data-choice="${answer}"]`);
    await activate('#submit');
    await expectText('#feedback', /Mission complete/);
    assert.equal(await xp(), initialXp + 100 * (index + 1));
    await activate('#feedback a[href="#connections"]');
    await visible('.capstone-evidence');
  }

  await expectText('.capstone a[href="#capstone"]', /Build the recovery plan/);
  await activate('.capstone a[href="#capstone"]');
  await visible('#recovery');
  const answers = {
    watershedA: ref('B19.1', 0),
    watershedB: ref('B19.1', 1),
    watershedAction: 'retain',
    filterA: ref('C10.1', 0),
    filterB: ref('C10.1', 1),
    filterTreatment: 'b',
    filterClaim: 'safety',
    powerReading: ref('P4.2.5', 0),
    capacityUnit: 'kWh',
    evaluation: 'microbes'
  };
  for (const [field, value] of Object.entries(answers)) {
    await select(`#recovery [name="${field}"]`, value);
  }
  await enter('#recovery-capacity', '0.25');
  await activate(submit);
  await expectText('#recovery-filter-feedback', /Turbidity measures cloudiness/);
  assert.equal(await xp(), initialXp + 300);

  await select('#recovery [name="filterClaim"]', 'clarity');
  await activate(submit);
  await expectText('#recovery-watershed-feedback', /100% tree cover gave 31 mg\/L/);
  await expectText('#recovery-filter-feedback', /40 cm setting gave 2 NTU/);
  await expectText('#recovery-power-feedback', /0\.25 kWh \(250 Wh\) to add/);
  await expectText('#recovery-evaluation-feedback', /Testing the filtered outflow for microbes/);
  await expectText('#recovery-feedback', /Recovery plan approved/);
  assert.equal(await xp(), initialXp + 600);

  await reload();
  await expectText('#recovery-feedback', /Recovery plan approved in a previous submission/);
  for (const [field, value] of Object.entries({ ...answers, filterClaim: 'clarity', capacity: '0.25' })) {
    assert.equal(await page.locator(`#recovery [name="${field}"]`).inputValue(), value, field);
  }
  assert.equal(await xp(), initialXp + 600);
  await activate(submit);
  assert.equal(await xp(), initialXp + 600);
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.CHROMIUM_CHANNEL || undefined,
    args: ['--disable-webgl', '--disable-webgl2']
  });
  try {
    const profile = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    page = await profile.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.setDefaultTimeout(8000);
    await page.goto(origin.href, { waitUntil: 'domcontentloaded' });
    await expectText('main', /Meridian Valley Research Station/i);
    const webgl = await page.evaluate(() => ['webgl', 'webgl2'].some(kind =>
      document.createElement('canvas').getContext(kind) !== null));
    assert.equal(webgl, false, 'This check requires WebGL to be disabled');
    assert.equal(await xp(), 0);
    console.log(JSON.stringify({ mode: 'browser emulation', browser: browser.version(), webgl, viewport }));
    await layout();
    await station('Greenhouse', greenhouse);
    await station('Motion', motion);
    await station('Titration', titration);
    await station('Reservoir', reservoir);
    assert.deepEqual(await snapshot(), {
      xp: 700,
      objectives: rehearsedObjectives,
      missions: rehearsedMissions,
      reservoirApproved: true
    });
    assert.deepEqual(pageErrors, []);
    console.log('PASS: full keyboard rehearsal; physical classroom hardware pending.');
  } catch (error) {
    if (page) {
      const focus = await page.evaluate(() => {
        const node = document.activeElement;
        return { name: node?.tagName, id: node?.id, text: node?.getAttribute('aria-label') || node?.textContent?.trim().slice(0, 90) };
      });
      console.error(JSON.stringify({ url: page.url(), focus, lastActions: history.slice(-24) }));
    }
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
