'use strict';

// Connects the headless worker admin API (/workers/v1/*) to the existing
// gateway/portal services (worker pool, token tracker, metrics, accounts,
// pauses, live quota, and interactive OAuth provider sign-in).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {WorkerError} = require('./worker-service.cjs');

const QUOTA_TIMEOUT_MS = 4500;

function readGatewayUsers(directory) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'), 'utf8'));
    return Array.isArray(raw?.users) ? raw.users : [];
  } catch (_) {
    return [];
  }
}

function withTimeout(promise, ms) {
  let timer = null;
  const race = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref();
  });
  return Promise.race([promise, race]).finally(() => { if (timer) clearTimeout(timer); });
}

function createWorkerHubAdapter({
  directory,
  hubUrl = '',
  workers,
  devices = null,
  admin = null,
  usage = null,
  metrics = null,
  tokens = null,
  pool = null,
  providerConnect = null,
  getActiveCounts = () => ({total: 0, workers: 0, members: 0, byWorker: {}}),
}) {
  const syncedFlows = new Map();

  function resolveAdminActor(adminKey = null) {
    const users = readGatewayUsers(directory);
    const owner = users.find(u => u && u.owner === true && u.role === 'admin')
      || users.find(u => u && u.role === 'admin' && u.enabled === true)
      || users.find(u => u && u.role === 'admin');
    if (!owner || !owner.name || !owner.email) {
      throw new WorkerError(503, 'No hub administrator account is configured in gateway-users.json.');
    }
    return {
      id: `wadm:${adminKey?.id || 'default'}`,
      name: owner.name,
      email: owner.email,
      role: 'admin',
      enabled: owner.enabled === true,
      headlessAdmin: owner.owner === true && owner.role === 'admin',
    };
  }

  function enrichWorkers(workerList, activeByWorker, tokenTotals24h) {
    return workerList.map(w => ({
      ...w,
      activeConnections: activeByWorker?.[w.id] || 0,
      tokens24h: tokenTotals24h?.[w.id] || {
        requests: 0,
        errors: 0,
        rateLimits: 0,
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        tokensPerHour: 0,
      },
    }));
  }

  async function machines() {
    const active = getActiveCounts();
    const tokenTotals24h = tokens ? tokens.workerTotals(24) : {};
    const workerList = enrichWorkers(workers.listWorkers(), active.byWorker, tokenTotals24h);
    let deviceList = [];
    if (devices) {
      try { deviceList = devices.list(readGatewayUsers(directory)); } catch (_) { deviceList = []; }
    }
    return {
      hubUrl,
      generatedAt: new Date().toISOString(),
      active: {total: active.total || 0, workers: active.workers || 0, members: active.members || 0},
      workers: workerList,
      devices: deviceList,
    };
  }

  async function listAccounts({includeQuota = true} = {}) {
    let poolInfo = {ready: workers.poolReady(), accounts: []};
    if (pool) {
      try {
        const st = await pool.status();
        poolInfo = {ready: Boolean(st?.ready), accounts: Array.isArray(st?.accounts) ? st.accounts : []};
      } catch (_) {}
    }
    const inPool = new Set(poolInfo.accounts);

    let snap = null;
    if (admin) {
      snap = await admin.snapshot();
    }
    const rawAccounts = Array.isArray(snap?.accounts) ? snap.accounts : [];

    let quotaByKey = {};
    if (includeQuota && usage && rawAccounts.length > 0) {
      try {
        const actor = resolveAdminActor();
        const fn = typeof usage.getForUser === 'function' ? usage.getForUser : usage.listForUser;
        const q = await withTimeout(fn(actor), QUOTA_TIMEOUT_MS);
        const list = Array.isArray(q?.accounts) ? q.accounts : Array.isArray(q) ? q : [];
        for (const item of list) {
          if (!item) continue;
          if (item.id) quotaByKey[item.id] = item;
          if (item.provider && item.email) {
            quotaByKey[`${item.provider}:${String(item.email).toLowerCase()}`] = item;
          }
        }
      } catch (_) {
        quotaByKey = {};
      }
    }

    const accounts = rawAccounts.map(acc => {
      const idHash = crypto.createHash('sha256').update(acc.id).digest('hex');
      const emailKey = acc.provider && acc.email ? `${acc.provider}:${String(acc.email).toLowerCase()}` : '';
      const q = quotaByKey[acc.id] || quotaByKey[idHash] || (emailKey ? quotaByKey[emailKey] : null) || null;
      return {
        id: acc.id,
        provider: acc.provider,
        email: acc.email || acc.label || acc.id,
        label: acc.label || acc.email || acc.id,
        owner: acc.owner || null,
        personal: acc.personal === true,
        visibility: acc.personal ? 'personal' : 'team',
        disabled: acc.disabled === true,
        pausedUntil: acc.pausedUntil || null,
        paused: Boolean(acc.pausedUntil && Date.parse(acc.pausedUntil) > Date.now()),
        inWorkerPool: inPool.has(acc.id),
        quota: q ? {
          checkedAt: q.checkedAt || null,
          plan: q.plan || q.planType || null,
          windows: (Array.isArray(q.windows) ? q.windows : []).map(w => ({
            label: w.label || w.name || 'win',
            remainingPct: typeof w.remaining === 'number' ? w.remaining : (typeof w.remainingPct === 'number' ? w.remainingPct : null),
            resetsAt: w.resetsAt || null,
          })),
          burnRates: q.burnRates || null,
          error: q.error || null,
        } : null,
      };
    });

    return {
      hubUrl,
      generatedAt: new Date().toISOString(),
      version: snap?.version || null,
      pool: poolInfo,
      accounts,
    };
  }

  async function setPause(input) {
    if (!admin) throw new WorkerError(503, 'Account administration is not available.');
    const actor = resolveAdminActor();
    if (!actor.enabled && !actor.headlessAdmin) {
      throw new WorkerError(503, `Hub admin '${actor.name}' is disabled. Enable it on the hub first.`);
    }
    const result = await admin.setPause(actor, {id: input.id, until: input.until});
    try { usage?.invalidateAccount?.(input.id); } catch (_) {}
    return result;
  }

  async function setSharing(input) {
    if (!admin) throw new WorkerError(503, 'Account administration is not available.');
    const actor = resolveAdminActor();
    if (!actor.enabled && !actor.headlessAdmin) {
      throw new WorkerError(503, `Hub admin '${actor.name}' is disabled. Enable it on the hub first.`);
    }
    let version = input.version;
    if (!version) {
      const snap = await admin.snapshot();
      version = snap.version;
    }
    const result = await admin.setVisibility(actor, {id: input.id, visibility: input.visibility, version});
    let poolAccounts = null;
    if (pool) {
      try {
        const synced = await pool.syncAccounts();
        poolAccounts = synced.accounts;
      } catch (_) {}
    }
    return {...result, poolAccounts};
  }

  async function syncPool() {
    if (!pool) throw new WorkerError(503, 'Worker pool management is not available.');
    const synced = await pool.syncAccounts();
    return {ok: true, accounts: synced.accounts};
  }

  async function analytics(query = {}) {
    const range = query.range || '24h';
    const tokenData = tokens ? tokens.query({range}) : null;
    let gatewayData = null;
    if (metrics) {
      try {
        const filters = {
          range,
          provider: query.provider || 'all',
          model: query.model || 'all',
        };
        gatewayData = typeof metrics.queryPublished === 'function'
          ? await metrics.queryPublished(filters) : metrics.query(filters);
      } catch (_) {
        gatewayData = null;
      }
    }
    // Enrich byWorker with friendly worker names.
    const names = new Map(workers.listWorkers().map(w => [w.id, w.name]));
    const byWorker = (tokenData?.byWorker || []).map(row => ({
      ...row,
      name: names.get(row.id) || row.id,
    }));
    const active = getActiveCounts();
    return {
      hubUrl,
      range,
      generatedAt: new Date().toISOString(),
      active: {total: active.total || 0, workers: active.workers || 0, members: active.members || 0},
      summary: {
        ...(tokenData?.summary || {
          requests: 0, errors: 0, rateLimits: 0,
          inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0,
          requestBytes: 0, responseBytes: 0,
          tokensPerHour: 0, requestsPerHour: 0,
          tokensLast1h: 0, tokensPerHour6h: 0, tokensPerHour24h: 0, tokensPerHour7d: 0,
          tokens24h: 0, requestsLast1h: 0, requests24h: 0,
        }),
        ttftP50Ms: gatewayData?.summary?.ttftP50Ms ?? null,
        ttftP95Ms: gatewayData?.summary?.ttftP95Ms ?? null,
        durationP50Ms: gatewayData?.summary?.durationP50Ms ?? null,
        durationP95Ms: gatewayData?.summary?.durationP95Ms ?? null,
        peakConcurrency: gatewayData?.summary?.peakConcurrency ?? 0,
      },
      hourly: tokenData?.hourly || [],
      byWorker,
      byModel: tokenData?.byModel || [],
      byProvider: gatewayData?.providers || [],
      insights: gatewayData?.insights || [],
    };
  }

  async function overview() {
    const [machineData, accountData] = await Promise.all([
      machines(),
      listAccounts({includeQuota: true}).catch(() => ({
        version: null,
        pool: {ready: workers.poolReady(), accounts: []},
        accounts: [],
      })),
    ]);
    const tokenRates = tokens ? tokens.rates() : null;
    const activeWorkers = machineData.workers.filter(w => w.status === 'active').length;
    const pausedAccounts = accountData.accounts.filter(a => a.paused).length;
    return {
      hubUrl,
      generatedAt: new Date().toISOString(),
      pool: accountData.pool,
      active: machineData.active,
      counts: {
        workerKeysTotal: machineData.workers.length,
        workerKeysActive: activeWorkers,
        devicesTotal: machineData.devices.length,
        accountsTotal: accountData.accounts.length,
        accountsInPool: accountData.pool.accounts.length,
        accountsPaused: pausedAccounts,
      },
      tokenRates,
      workers: machineData.workers,
      devices: machineData.devices,
      accounts: accountData.accounts,
      version: accountData.version,
    };
  }

  async function providerStart(adminKey, input) {
    if (!providerConnect) throw new WorkerError(503, 'Provider sign-in is not available.');
    const actor = resolveAdminActor(adminKey);
    if (!actor.enabled && !actor.headlessAdmin) {
      throw new WorkerError(503, `Hub admin '${actor.name}' is disabled. Enable it on the hub first.`);
    }
    syncedFlows.delete(actor.id);
    return providerConnect.start(actor, {
      provider: input.provider,
      visibility: input.visibility || 'team',
    });
  }

  async function providerComplete(adminKey, callbackUrl) {
    if (!providerConnect) throw new WorkerError(503, 'Provider sign-in is not available.');
    const actor = resolveAdminActor(adminKey);
    return providerConnect.submit(actor, {callback: callbackUrl});
  }

  async function providerStatus(adminKey) {
    if (!providerConnect) throw new WorkerError(503, 'Provider sign-in is not available.');
    const actor = resolveAdminActor(adminKey);
    const st = await providerConnect.status(actor);
    if (st?.status === 'complete' && pool) {
      const marker = `${st.provider}:${st.account}:${st.visibility}`;
      if (syncedFlows.get(actor.id) !== marker) {
        try {
          const synced = await pool.syncAccounts();
          syncedFlows.set(actor.id, marker);
          return {...st, poolSynced: true, poolAccounts: synced.accounts};
        } catch (_) {
          return {...st, poolSynced: false};
        }
      }
      return {...st, poolSynced: true};
    }
    return st;
  }

  async function providerCancel(adminKey) {
    if (!providerConnect) throw new WorkerError(503, 'Provider sign-in is not available.');
    const actor = resolveAdminActor(adminKey);
    syncedFlows.delete(actor.id);
    await providerConnect.cancel(actor);
    return {status: 'idle'};
  }

  return {
    overview,
    machines,
    analytics,
    listAccounts,
    setPause,
    setSharing,
    syncPool,
    providerStart,
    providerComplete,
    providerStatus,
    providerCancel,
  };
}

module.exports = {createWorkerHubAdapter};
