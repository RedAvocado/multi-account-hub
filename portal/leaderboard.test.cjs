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
