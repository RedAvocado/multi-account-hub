'use strict';
// Load a separate copy of the observer with the JS implementation only.
const id = require.resolve('../../portal/stream-inspector.cjs');
const saved = require.cache[id];
const previous = process.env.HUB_RUST_INSPECTOR;
try {
  delete require.cache[id];
  process.env.HUB_RUST_INSPECTOR = '0';
  module.exports = require(id);
} finally {
  if (previous === undefined) delete process.env.HUB_RUST_INSPECTOR;
  else process.env.HUB_RUST_INSPECTOR = previous;
  if (saved) require.cache[id] = saved;
  else delete require.cache[id];
}
