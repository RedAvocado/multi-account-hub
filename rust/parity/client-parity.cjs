'use strict';
// Synthetic data only. Compare the JS and native paths in a staging checkout.
const assert = require('node:assert/strict');
const {frame, deflate, plain} = require('./wire.cjs');
const ref = require('./reference.cjs');
const source = require.resolve('../../portal/stream-inspector.cjs');
const api = require(source);
const native = require('../hub_scan.node');
const original = native.wsClient;
const limit = 256 * 1024;
const stats = {comparisons: 0, chunks: 0, mutations: 0, faultCases: 0};
assert(api.inspectorStatus().wsClientLoaded);
const create = 'response.create';
const body = plain({type: create, input: [{model: 'wrong', type: 'wrong', message: 'one ☃ \\ " two'}], model: 'gpt-test'});
const raw = frame(body, false, true);
const compressed = frame(deflate(body), true, true);
const missing = frame(plain({type: create}), false, true);
const cancel = frame(plain({type: 'response.cancel', model: 'claude-other'}), false, true);
const done = frame(plain({type: 'response.completed'}));
const part = frame(plain({type: 'response.output_text.delta', delta: 'ok'}));
const fail = frame(plain({type: 'error', status: 503, code: 'overloaded_error'}));
const ping = frame(Buffer.from([0x81, 0xff]), false, true, 9);
const c = b => ['feedClient', b];
const s = b => ['feedServer', b];
const join = (...bufs) => Buffer.concat(bufs);
function session(module, throwing) {
  const log = [];
  const record = label => value => {
    log.push([label, {...value}]);
    if (throwing) throw Error('injected callback failure');
  };
  const parser = module.createWsResponsesInspector({
    onTurnStart: record('start'), onTurnFirstToken: record('first'), onTurnEnd: record('end'),
  });
  return {parser, log};
}
function compare(actions, module = api, throwing = false) {
  const a = session(ref, throwing), b = session(module, throwing);
  for (const [method, chunk] of actions) {
    const copy = Buffer.from(chunk);
    a.parser[method](chunk);
    b.parser[method](chunk);
    assert(chunk.equals(copy));
    assert.deepEqual(b.log, a.log);
    stats.chunks++;
  }
  a.parser.close();
  b.parser.close();
  assert.deepEqual(b.log, a.log);
  stats.comparisons++;
  return b.log;
}
const split = (b, i) => [c(b.subarray(0, i)), c(b.subarray(i))];
for (const f of [raw, compressed]) {
  const before = api.inspectorStatus();
  const log = compare([c(f), s(part), s(done)]);
  assert.equal(log[0][1].requestBytes, body.length);
  assert.equal(log[0][1].model, 'gpt-test');
  assert.equal(api.inspectorStatus().wsClientCalls, before.wsClientCalls + 1);
  compare([c(f), s(part), c(f), c(missing), s(fail)], api, true);
  compare([c(join(cancel, missing, ping, f, f, missing)), s(done)]);
  for (let i = 0; i <= f.length; i++) compare([...split(f, i), s(done), c(missing)]);
  // Reference public callbacks still get the full field set and the original preview.
  const publicEvents = mod => {
    const messages = [];
    const parser = mod.createWsFrameParser({onMessage: m => messages.push(m)});
    for (let i = 0; i < f.length; i += 7) parser.feed(f.subarray(i, i + 7));
    parser.feed(f);
    return messages;
  };
  const prev = api.inspectorStatus().wsClientCalls;
  assert.deepEqual(publicEvents(api), publicEvents(ref));
  assert.equal(api.inspectorStatus().wsClientCalls, prev);
  for (const backing of [new SharedArrayBuffer(f.length), new ArrayBuffer(f.length, {maxByteLength: f.length + 16})]) {
    const chunk = Buffer.from(backing);
    f.copy(chunk);
    compare([c(chunk), s(done)]);
    assert.equal(api.inspectorStatus().wsClientCalls, prev);
  }
  const start = f.length - (f === raw ? body : deflate(body)).length;
  for (const mask of [0, 1, 0x7fffffff, 0x80000000, 0xfedcba98, 0xffffffff]) {
    const wire = Buffer.from(f);
    const diff = wire.readUInt32LE(start - 4) ^ mask;
    wire.writeUInt32LE(mask, start - 4);
    for (let j = start; j < wire.length; j++) wire[j] ^= diff >>> (8 * ((j - start) & 3));
    compare([c(join(ping, wire, raw)), s(done)]);
  }
}
for (const level of [null, 0, 1, 6, 9]) {
  function message(data) {
    return frame(level === null ? data : deflate(data, level), level !== null, true);
  }
  const payload = level === null ? body : deflate(body, level);
  for (let i = 0; i <= payload.length; i++) {
    const a = frame(payload.subarray(0,i), level !== null, true, 1, false);
    const z = frame(payload.subarray(i), false, true, 0);
    compare([c(a), c(ping), c(z), s(part), s(done)]);
  }
  for (const data of [
    '{"model":"first","model":"last","type":"response.create"}',
    '{"type":"response.cancel","type":"response.create","model":"skip"}',
    '{"type":"response.create","model":false,"model":"second"}',
    '{"type":"response.create","model":"first","model":"second"}',
    '{"type":"response.create","model":"gpt-\\/test"}',
    '{"type":"response.create","model":"gpt-\\u0031"}',
    '{"type":"response.create","model":"gpt-1"',
    '{"model":"fallback","type":"response.cancel"}',
    '{"model":"wrong","type":"response.creat\\u0065"}',
    '{"x":{"type":"response.create"},"model":"new"}',
    '{"model":"a","type":null,"type":"response.create"}',
    '{"model":"\\t gpt-test \\t","type":"response.create"}',
    '{"x":-2.5e+2,"y":false,"z":null,"type":"response.create","model":"gemini-test"}',
    '{"type":"response.create","model":"gpt-test","input":"\\n"}',
    'null', '[]', '{}', '', '   ', ',"model":"wrong"',
    ...['', '  ', '🍏', 'gpt-\\', 'claude-test', 'grok-test', 'bad input', 'gpt-1\n',
      'a'.repeat(120), 'a'.repeat(121), 'a'.repeat(128), 'a'.repeat(129)]
      .map(model => JSON.stringify({type: create, model})),
  ]) compare([c(cancel), c(message(Buffer.from(data))), s(done), c(missing), s(done)]);
  compare([c(frame(payload, level !== null, true, 2)), c(frame(payload, level !== null, false)), s(fail)]);
}
function sized(n) {
  const out = Buffer.alloc(n, 32);
  body.copy(out);
  return out;
}
for (const size of [125, 126, 127, 511, 512, 513, 1023, 1024, 65535, 65536, limit, limit + 1, 2 * limit, 2 * limit + 1]) {
  const data = sized(size);
  for (const flate of [false, true]) {
    const f = frame(flate ? deflate(data) : data, flate, true);
    for (const parts of [[c(f)], split(f, f.length - 1)]) {
      const events = compare([...parts, s(done)]);
      if (flate && size > 2 * limit) assert.equal(events.length, 0);
      else assert.equal(events[0][1].requestBytes, size);
    }
  }
}
// Four literal DEFLATE blocks plus the start of a sync flush. Probe the
// exact wire bound independently of the decoded size and compressor version.
for (const n of [limit - 1, limit, limit + 1]) {
  const b = sized(n - 21);
  const fragments = [];
  for (let i = 0; i < b.length; i += 65535) {
    const block = b.subarray(i, i + 65535), h = Buffer.alloc(5);
    h.writeUInt16LE(block.length, 1);
    h.writeUInt16LE(0xffff ^ block.length, 3);
    fragments.push(h, block);
  }
  const encoded = join(...fragments, Buffer.from([0]));
  assert.equal(encoded.length, n);
  const wire = frame(encoded, true, true);
  for (const actions of [[c(wire)], split(wire, 6123)]) {
    const log = compare([...actions, s(done)]);
    if (n > limit) assert.equal(log.length, 0);
    else assert.equal(log[0][1].requestBytes, b.length);
  }
}
// Successful metadata misses reuse the decoded bytes. No second inflate,
// byte count, or turn cancellation may occur for a confirmed oversize drop.
const withoutModel = frame(deflate(plain({type:create, input:['x'.repeat(14000)]})), true, true);
const tooLarge = frame(deflate(sized(2 * limit + 1)), true, true);
for (const splitCompressed of [false, true]) {
  const pieces = f => splitCompressed ? split(f, 23) : [c(f)];
  const steps = [c(raw), ...pieces(tooLarge), s(done), ...pieces(withoutModel), s(done)];
  const prev = api.inspectorStatus();
  const log = compare(steps);
  assert.equal(log.length, 6);
  assert.equal(log[2][1].statusCode, 200);
  assert.equal(log[3][1].model, 'gpt-test');
  assert.equal(api.inspectorStatus().wsClientCalls, prev.wsClientCalls + 2);
  assert.equal(api.inspectorStatus().wsClientOversize, prev.wsClientOversize + 1);
  const zlib = require('node:zlib');
  const originalInflate = zlib.inflateRawSync;
  let inflated = 0;
  try {
    zlib.inflateRawSync = (...args) => { inflated++; return originalInflate(...args); };
    const test = session(api);
    for (const [op, data] of steps) test.parser[op](data);
    test.parser.close();
    assert.deepEqual(test.log, log);
    assert.equal(inflated, 0);
  } finally { zlib.inflateRawSync = originalInflate; }
}
// Deterministic valid and malformed text and compressed bytes. Compare
// callback effects, including last-model carry over to a later request.
let seed = 0x8347abed;
function rand(n) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed / 2**32 * n);
}
const cases = [body, plain({model: 'gpt-first', type: create, input: ['a'.repeat(4096)]}),
  plain({type: create, input: [{bad: 'wrong', model: 'wrong', text: '123\\ " ☃ / '.repeat(200)}], model: 'claude-second'}),
  plain({nested: ['hi', {type: 'response.create', model: 'x'}], model: 'foo', type: create})];
const inputs = cases.flatMap(v => [[v,false], ...[0,1,6,9].map(level => [deflate(v,level),true])]);
for (let i = 0; i < 12000; i++) {
  const [sample, flate] = inputs[rand(inputs.length)];
  let data = Buffer.from(sample);
  if (i % 4 === 0) data = data.subarray(0, rand(data.length));
  else if (i % 4 === 1) data = join(data, Buffer.alloc(1 + rand(12), rand(256)));
  else for (let j = 0; j <= rand(3); j++) data[rand(data.length)] ^= 1 << rand(8);
  const f = frame(data, flate, true);
  const pieces = i % 3 === 1 ? split(f, rand(f.length)) : [c(f)];
  compare([c(cancel), ...pieces, s(done), c(missing), s(done)]);
  stats.mutations++;
}
function reload() { delete require.cache[source]; return require(source); }
try {
  process.env.HUB_WS_CLIENT = '0';
  const disabled = reload();
  assert(!disabled.inspectorStatus().wsClientLoaded && disabled.inspectorStatus().loaded);
  compare([c(compressed), c(raw), s(done)], disabled);
  delete process.env.HUB_WS_CLIENT;
  let armed = false, attempts = 0;
  native.wsClient = (...args) => {
    if (!armed) return original(...args);
    attempts++;
    return null;
  };
  const decline = reload();
  assert(decline.inspectorStatus().wsClientLoaded);
  armed = true;
  for (const actions of [[c(raw)], [c(compressed)], split(compressed, 21)]) {
    attempts = 0;
    compare([...actions, s(done)], decline);
    assert.equal(attempts, 1);
    assert.equal(decline.inspectorStatus().wsClientFaults, 0);
  }
  attempts = 0;
  compare([c(compressed.subarray(0, -1))], decline);
  assert.equal(attempts, 0);
  assert(!reload().inspectorStatus().wsClientLoaded);
  const detached = Buffer.alloc(80);
  structuredClone(detached.buffer, {transfer:[detached.buffer]});
  for (const bad of [true, 0, 1n, Symbol(), undefined, {}, {bytes: -2, model: 'bad'},
    'alias', detached, Buffer.alloc(0), Buffer.alloc(2 * limit + 1), Buffer.from(new SharedArrayBuffer(50)),
    Buffer.from(new ArrayBuffer(60, {maxByteLength:80})), 524289, 524290, {bytes: 500000, model: 'x'},
    {bytes: 12, model: 'bad'}, {bytes: 524289, model:'x'}, {bytes: 66, model:'☃'},
    {bytes: 41, model: 'x'.repeat(129)}, Object.create({bytes: body.length, model:'inherited'}),
    {bytes: 67, get model() { throw Error('access'); }}, 'throw']) {
    armed = false;
    native.wsClient = (...args) => {
      if (!armed) return original(...args);
      if (bad === 'alias') return args[0].subarray(args[1], args[1] + args[2]);
      if (bad === 'throw') throw Error('injected');
      return bad;
    };
    const mod = reload();
    assert(mod.inspectorStatus().wsClientLoaded);
    armed = true;
    compare([c(compressed), c(raw), s(done)], mod);
    const st = mod.inspectorStatus();
    assert.equal(st.wsClientFaults, 1);
    assert(st.loaded && !st.wsClientLoaded);
    assert(!reload().inspectorStatus().wsClientLoaded);
    stats.faultCases++;
  }
  for (const wrongRaw of [524289, Buffer.alloc(32)]) {
    armed = false;
    native.wsClient = (...args) => armed ? wrongRaw : original(...args);
    const mod = reload();
    assert(mod.inspectorStatus().wsClientLoaded);
    armed = true;
    compare([c(raw), s(done)], mod);
    assert.equal(mod.inspectorStatus().wsClientFaults, 1);
    stats.faultCases++;
  }
} finally {
  native.wsClient = original;
  delete process.env.HUB_WS_CLIENT;
}
const status = api.inspectorStatus();
assert(status.wsClientCalls > 100 && status.wsClientCompressed > 100);
assert.equal(status.wsClientFaults, 0);
assert.equal(status.fallbacks, 0);
console.log(JSON.stringify({...stats, status}));
