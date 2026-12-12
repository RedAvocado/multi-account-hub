'use strict';

// Why a model request failed, read from the error body the proxy returned
// (HTTP 4xx/5xx body, or a WebSocket `error` / `response.failed` event).
//
// The text may be cut off (the WebSocket inspector keeps only the first 512
// bytes of each event), so fields are pulled out with patterns, not JSON.parse.
// Only error codes, types and timing hints are kept: never messages, prompts
// or keys.
//
// `kind` sorts the failure into the question people actually ask:
//   upstream_overloaded  the provider said it is overloaded (not our quota)
//   upstream_rate_limit  the provider rate-limited the route or request rate
//   hub_cooldown         the hub had every account for the model paused, and
//                        `cause` says what paused them
//   usage_limit          a real plan or credit limit on the account
//   auth                 the account's sign-in was rejected
//   client               the request itself was rejected (bad model, too long)
//   upstream_error       any other provider-side failure
const MAX_SCAN = 8192;

const OVERLOADED = /server_is_overloaded|overloaded_error|\boverloaded\b|service_unavailable|model_overloaded|capacity/i;
const ROUTE_LIMIT = /route_rate_limit_exceeded|rate_limit_exceeded|rate_limit_error|too_many_requests|requests? per (?:minute|second)/i;
const USAGE_LIMIT = /usage_limit_reached|usage_not_included|insufficient_quota|quota_exceeded|resource_exhausted|credit|billing|weekly limit|limit reached/i;
const AUTH = /invalid_api_key|unauthori[sz]ed|authentication_error|token_expired|refresh_token|invalid_grant|permission_denied|forbidden/i;
const CLIENT = /invalid_request_error|model_not_found|context_length|unsupported|bad_request|not_found_error/i;

function field(text, name) {
  const match = new RegExp(`"${name}"\\s*:\\s*"([^"\\\\]{1,160})`).exec(text);
  return match ? match[1] : null;
}

function numberField(text, name) {
  const match = new RegExp(`"${name}"\\s*:\\s*"?(\\d{1,9})`).exec(text);
  return match ? Number(match[1]) : null;
}

function cleanCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().slice(0, 80);
  return /^[A-Za-z0-9_.:-]+$/.test(code) ? code : null;
}

function classify(text, status) {
  if (OVERLOADED.test(text)) return 'upstream_overloaded';
  if (USAGE_LIMIT.test(text)) return 'usage_limit';
  if (ROUTE_LIMIT.test(text)) return 'upstream_rate_limit';
  if (AUTH.test(text) || status === 401 || status === 403) return 'auth';
  if (status === 429) return 'upstream_rate_limit';
  if (CLIENT.test(text) || (status >= 400 && status < 500)) return 'client';
  return 'upstream_error';
}

/**
 * @param {string|Buffer} body error body or event text, possibly truncated
 * @param {{status?: number, retryAfter?: string|number}} [hints]
 * @returns {null | {kind, code, type, status, cause, upstreamCode, resetSeconds, retryAfterSeconds}}
 */
function parseErrorReason(body, {status = 0, retryAfter = null} = {}) {
  try {
    const text = (Buffer.isBuffer(body) ? body.toString('utf8', 0, MAX_SCAN) : String(body ?? '')).slice(0, MAX_SCAN);
    if (!text && !status) return null;
    const bodyStatus = numberField(text, 'status');
    const effectiveStatus = Number(status) || bodyStatus || 0;
    const code = cleanCode(field(text, 'code'));
    const type = cleanCode(field(text, 'type'));
    const resetSeconds = numberField(text, 'reset_seconds');
    const headerRetry = Number.parseInt(retryAfter, 10);
    const bodyRetry = numberField(text, 'retry-after') ?? numberField(text, 'Retry-After');
    const retryAfterSeconds = Number.isFinite(headerRetry) ? headerRetry : bodyRetry;

    // The hub's own "every account is paused" reply names the upstream error
    // that caused the pause. Classify by that cause, not by the 429 status.
    const lastUpstream = field(text, 'last_upstream_error');
    if (code === 'model_cooldown' || /cooling down/i.test(text)) {
      const upstreamCode = cleanCode(lastUpstream ? lastUpstream.split(':')[0] : null);
      const causeText = lastUpstream || text;
      const cause = /cooling down|model_cooldown/.test(causeText) && !lastUpstream ? 'unknown' : classify(causeText, 0);
      return {kind: 'hub_cooldown', code: 'model_cooldown', type, status: effectiveStatus || 429,
        cause, upstreamCode, resetSeconds, retryAfterSeconds};
    }
    // "error" events carry the code inside a nested object; also accept a
    // bare code-like string when there is no JSON.
    const fallbackCode = !code && /^[a-z0-9_]{3,80}$/i.test(text.trim()) ? text.trim() : null;
    return {
      kind: classify(text, effectiveStatus), code: code || fallbackCode, type, status: effectiveStatus,
      cause: null, upstreamCode: null, resetSeconds, retryAfterSeconds,
    };
  } catch (_) {
    return null;
  }
}

// Collects the first bytes of an error response body. Successful responses
// cost nothing: nothing is kept unless the status is 4xx/5xx.
function createErrorBodyCapture(limit = 4096) {
  let chunks = [], size = 0, active = null;
  return {
    feed(chunk, statusCode) {
      if (active === null) active = Number(statusCode) >= 400;
      if (!active || size >= limit) return;
      const piece = chunk.subarray(0, limit - size);
      chunks.push(piece); size += piece.length;
    },
    result(statusCode, headers = {}) {
      if (!(Number(statusCode) >= 400)) return null;
      return parseErrorReason(Buffer.concat(chunks, size), {status: statusCode, retryAfter: headers['retry-after']});
    },
  };
}

module.exports = {parseErrorReason, createErrorBodyCapture};
