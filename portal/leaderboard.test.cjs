'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./public/portal.js'), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('const activityPeriods ='), source.indexOf('const usageList =')), context);
const person = (name, week, day, tenMinutes) => ({name, email:name + '@example.org', windows:Object.fromEntries(Object.entries({week, day, tenMinutes}).map(([key, requests]) => [key,{requests, requestBytes:3, responseBytes:8}]))});
const people = [person('riley',80,5,2),person('jordan',100,20,1),person('avery',80,30,24),person('sam',0,0,0)];

test('leaderboard ranks each rolling period, preserves competition ties and does not medal zero activity', () => {
  const ranked = key => Array.from(context.rankActivity(people,key), entry => `${entry.place}:${entry.person.name}`);
  assert.deepEqual(ranked('week'), ['1:jordan','2:avery','2:riley','0:sam']);
  assert.deepEqual(ranked('day'), ['1:avery','2:jordan','3:riley','0:sam']);
  assert.deepEqual(ranked('tenMinutes'), ['1:avery','2:riley','3:jordan','0:sam']);
});

function element(tag, text, className) {
  return {tag, textContent:text, className, childNodes:[], attributes:{},
    append(...children) { this.childNodes.push(...children); }, replaceChildren(...children) { this.childNodes = children; },
    setAttribute(key,value) { this.attributes[key] = value; }, addEventListener(key,handler) { this[key] = handler; }};
}
const descendants = node => [node, ...node.childNodes.flatMap(descendants)];
test('period buttons rerank without replacing focused controls; a refresh retains selection', () => {
  const root = element('div'), render = context.activityBoard(root,'riley',element,String,String);
  render(people);
  const button = descendants(root).find(node => node.tag==='button' && node.textContent==='24 hours');
  button.click(); render(people);
  assert.ok(descendants(root).includes(button)); assert.equal(button.attributes['aria-pressed'], 'true');
  const first = descendants(root).find(node => node.className==='podium-card place-1');
  assert.ok(descendants(first).some(node => node.textContent==='avery'));
  assert.ok(descendants(root).some(node => node.className==='board-you'));
  assert.ok(descendants(first).some(node => node.className==='board-hot'));
  assert.ok(descendants(first).some(node => node.tag==='progress' && node.value===30 && node.max===30));
});
test('a solo member gets requests and byte totals without a medal or podium; quiet periods have a clear state', () => {
  const root = element('div'), render = context.activityBoard(root,'riley',element,String,String);
  render([people[0]]);
  assert.ok(descendants(root).some(node => node.className==='board-traffic' && node.textContent.includes('3') && node.textContent.includes('8')));
  assert.ok(descendants(root).some(node => node.className==='board-count' && node.textContent==='80'));
  assert.ok(!descendants(root).some(node => /podium|medal/.test(node.className)));
  render([people[3]]); assert.ok(descendants(root).some(node => node.textContent?.includes('quiet stretch')));
});

const findClass = (root, name) => descendants(root).find(node => node.className === name);
const detailsButton = root => descendants(root).find(node => node.tag === 'button' && node.textContent === 'Token details');
const report = {inputTokens: 12000, outputTokens: 345, cachedTokens: 6789, totalTokens: 12345, usageSamples: 4, eligibleRequests: 4};

test('token details show exact counts and coverage across refreshes and period changes without affecting ranks', () => {
  const root = element('div'), render = context.activityBoard(root, 'sam', element, String, String);
  const row = person('sam', 4, 3, 1);
  row.windows.week.tokens = report;
  row.windows.day.tokens = {...report, usageSamples: 1, eligibleRequests: 2};
  render([row, person('riley', 2, 5, 0)]);
  const toggle = detailsButton(root);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  const first = findClass(root, 'podium-card place-1');
  const total = findClass(first, 'board-tokens');
  assert.match(total.textContent, /tokens$/);
  assert.match(total.title, /12345 total/);
  assert.ok(!findClass(root, 'board-token-detail'));
  toggle.click();
  render([row, person('riley', 2, 5, 0)]);
  assert.equal(detailsButton(root), toggle);
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  assert.match(findClass(root, 'board-token-guide').textContent, /Input includes cached tokens/);
  assert.equal(findClass(root, 'board-token-detail').textContent, '12345 total · 12000 input (6789 cached) · 345 output · Reports for 4 of 4 tracked requests');
  descendants(root).find(node => node.textContent === '24 hours').click();
  const second = findClass(root, 'podium-card place-2');
  assert.ok(findClass(second, 'board-you'));
  assert.match(findClass(second, 'board-tokens').textContent, /partial/);
  assert.match(findClass(second, 'board-token-detail').textContent, /1 of 2 tracked requests \(3 requests overall\)/);
  toggle.click();
  assert.ok(!findClass(root, 'board-token-detail'));
});

test('older activity, missing reports and inconsistent counters never imply zero tokens or complete coverage', () => {
  const root = element('div'), render = context.activityBoard(root, 'sam', element, String, String);
  const row = person('sam', 12, 1, 0);
  row.windows.week.requestBytes = row.windows.week.responseBytes = 0;
  for (const tokens of [undefined, null, {}, {...report, usageSamples: 0}, {...report, usageSamples: 5}, {...report, inputTokens: -1}]) {
    row.windows.week.tokens = tokens;
    render([row]);
    assert.equal(findClass(root, 'board-tokens').textContent, 'Tokens unavailable');
    assert.equal(findClass(root, 'board-traffic').textContent, 'Data unavailable');
  }
  row.windows.week.tokens = report; // All new requests reported usage, but the period includes older records.
  row.windows.week.responseBytes = 40;
  render([row]);
  assert.match(findClass(root, 'board-traffic').textContent, /40/);
  assert.match(findClass(root, 'board-tokens').textContent, /partial/);
  assert.equal(findClass(root, 'board-count').textContent, '12');
  detailsButton(root).click();
  assert.match(findClass(root, 'board-token-guide').textContent, /Older activity/);
  assert.match(findClass(root, 'board-token-detail').textContent, /4 of 4 tracked requests \(12 requests overall\)/);
});
