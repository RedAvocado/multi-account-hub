'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createModelPicker} = require('./model-picker-service.cjs');
const {readAddedModels, ADDED_FILE} = require('./model-lists.cjs');

const claude = {data: ['claude-opus-5-6', 'claude-opus-5', 'claude-haiku-5-5'].map(id => ({id, display_name: id.toUpperCase()}))};
const codex = {models: ['gpt-6.3-astra', 'gpt-6-astra'].map(slug => ({slug, display_name: slug, visibility: 'list'}))};
const riley = {name: 'riley'};
function setup(t, lists = {claude, codex}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-models-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return {directory, picker: createModelPicker({directory, fetchList: async app => { if (!lists[app]) throw new Error('offline'); return lists[app]; }})};
}
const states = (data, app) => data.apps.find(item => item.app === app).models?.map(model => [model.id, model.state]);

test('administrators see what is left off, and can add and remove it', async t => {
  const {directory, picker} = setup(t);
  let data = await picker.snapshot(riley);
  assert.deepEqual(states(data, 'claude'), [['claude-opus-5-6', 'latest'], ['claude-haiku-5-5', 'latest'], ['claude-opus-5', 'off']]);
  assert.equal(states(data, 'gemini'), undefined, 'one unavailable list does not break the others');
  data = await picker.setAdded({app: 'claude', id: 'claude-opus-5', added: true}, riley);
  await picker.setAdded({app: 'codex', id: 'gpt-6-astra', added: true}, riley);
  assert.equal(states(data, 'claude')[2][1], 'added');
  assert.deepEqual(readAddedModels(directory), {claude: ['claude-opus-5'], codex: ['gpt-6-astra'], gemini: []});
  assert.equal(fs.statSync(path.join(directory, ADDED_FILE)).mode & 0o777, 0o600);
  data = await picker.setAdded({app: 'claude', id: 'claude-opus-5', added: false}, riley);
  assert.equal(states(data, 'claude')[2][1], 'off');
  assert.deepEqual(readAddedModels(directory).codex, ['gpt-6-astra']);
  assert.deepEqual(fs.readdirSync(directory), [ADDED_FILE]);
});

test('unknown models, malformed requests and a damaged file change nothing', async t => {
  const {directory, picker} = setup(t);
  for (const [input, status] of [[{app: 'claude', id: 'claude-nope', added: true}, 404], [{app: 'gemini', id: 'gemini-4-neon', added: true}, 503],
    [{app: 'other', id: 'x', added: true}, 400], [{app: 'claude', id: '../x', added: true}, 400], [{app: 'claude', id: 'claude-opus-5', added: 1}, 400],
    [{app: 'claude', id: 'claude-opus-5', added: true, extra: 1}, 400], [null, 400]]) {
    await assert.rejects(picker.setAdded(input, riley), error => error.status === status);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
  fs.writeFileSync(path.join(directory, ADDED_FILE), '{"version":1,"added":{}}');
  assert.deepEqual(readAddedModels(directory), {claude: [], codex: [], gemini: []});
  await assert.rejects(picker.setAdded({app: 'claude', id: 'claude-opus-5', added: true}, riley));
  assert.equal(fs.readFileSync(path.join(directory, ADDED_FILE), 'utf8'), '{"version":1,"added":{}}');
});
