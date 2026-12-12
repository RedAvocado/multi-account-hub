'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseErrorReason, createErrorBodyCapture} = require('./error-reason.cjs');

// Real bodies seen on 2026-12-12 while gpt-6.3-astra was overloaded.
const HUB_COOLDOWN = '{"error":{"code":"model_cooldown","last_upstream_error":"server_is_overloaded: Our servers are currently overloaded. Please try again later.","message":"All credentials for model gpt-6.3-astra are cooling down (last error: server_is_overloaded: Our servers are currently overloaded. Please try again later.)","model":"gpt-6.3-astra","reset_seconds":49,"reset_time":"48s"}}';
const WS_OVERLOADED = '{"type":"error","status":503,"headers":{"Retry-After":"2"},"error":{"type":"service_unavailable_error","code":"server_is_overloaded","headers":{"retry-after":"2"},"message":"Our servers are currently overloaded. Please try again later."}}';
const ROUTE_LIMIT = '{"detail":"Rate limit exceeded","error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}';
const USAGE_LIMIT = '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"plus","resets_in_seconds":3600}}';

test('a hub cooldown is labelled with the upstream error that caused it', () => {
  const reason = parseErrorReason(HUB_COOLDOWN, {status: 429, retryAfter: '49'});
  assert.equal(reason.kind, 'hub_cooldown');
  assert.equal(reason.cause, 'upstream_overloaded');
  assert.equal(reason.upstreamCode, 'server_is_overloaded');
  assert.equal(reason.code, 'model_cooldown');
  assert.equal(reason.resetSeconds, 49);
  assert.equal(reason.retryAfterSeconds, 49);
  assert.equal(reason.status, 429);
});

test('a hub cooldown caused by a route rate limit says so', () => {
  const body = HUB_COOLDOWN.replace(/server_is_overloaded: Our servers are currently overloaded\. Please try again later\./g, 'route_rate_limit_exceeded: Rate limit exceeded');
  const reason = parseErrorReason(body, {status: 429});
  assert.equal(reason.cause, 'upstream_rate_limit');
  assert.equal(reason.upstreamCode, 'route_rate_limit_exceeded');
});

test('WebSocket overload events keep their real status, even when cut off', () => {
  const reason = parseErrorReason(WS_OVERLOADED.slice(0, 180));
  assert.equal(reason.kind, 'upstream_overloaded');
  assert.equal(reason.status, 503);
  assert.equal(reason.code, 'server_is_overloaded');
  assert.equal(reason.retryAfterSeconds, 2);
});

test('route rate limits, real usage limits and auth failures are told apart', () => {
  assert.equal(parseErrorReason(ROUTE_LIMIT, {status: 429}).kind, 'upstream_rate_limit');
  const usage = parseErrorReason(USAGE_LIMIT, {status: 429});
  assert.equal(usage.kind, 'usage_limit');
  assert.equal(usage.type, 'usage_limit_reached');
  assert.equal(parseErrorReason('{"error":{"code":"invalid_api_key"}}', {status: 401}).kind, 'auth');
  assert.equal(parseErrorReason('', {status: 404}).kind, 'client');
  assert.equal(parseErrorReason('', {status: 502}).kind, 'upstream_error');
});

test('messages are never kept, only codes', () => {
  const reason = parseErrorReason(HUB_COOLDOWN, {status: 429});
  assert.ok(!JSON.stringify(reason).includes('Our servers'));
});

test('the body capture ignores successful responses and caps error bodies', () => {
  const ok = createErrorBodyCapture(16);
  ok.feed(Buffer.from('{"output":"secret prompt text"}'), 200);
  assert.equal(ok.result(200), null);

  const failed = createErrorBodyCapture(4096);
  failed.feed(Buffer.from(HUB_COOLDOWN.slice(0, 100)), 429);
  failed.feed(Buffer.from(HUB_COOLDOWN.slice(100)), 429);
  const reason = failed.result(429, {'retry-after': '49'});
  assert.equal(reason.kind, 'hub_cooldown');
  assert.equal(reason.retryAfterSeconds, 49);

  const capped = createErrorBodyCapture(8);
  capped.feed(Buffer.alloc(100, 0x61), 500);
  assert.equal(capped.result(500).kind, 'upstream_error');
});
