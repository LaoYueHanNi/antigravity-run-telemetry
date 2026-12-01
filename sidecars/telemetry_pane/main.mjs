/**
 * Run Telemetry Sidecar Backend
 * 复用 lib/telemetry.mjs 解析单会话每轮 Agent RUN 与跨会话每日汇总数据。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  buildSessionDailyBuckets,
  formatModelDisplayName,
  parseCheckpointSteps,
  parseGeneratorModelMap,
  parseRuns,
  readJsonl,
  toLocalDateKey,
} from '../../lib/telemetry.mjs';
import { getContextReport, getTaskLog, lsRequest, refreshCatalog } from './context_service.mjs';
import { isLoopbackHostname, normalizeLsHostname, writeJsonAtomic } from './context_utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATA_DIR = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(__dirname, '.data');
const MODEL_MAP_PATH = join(DATA_DIR, 'antigravity-model-map.json');
const DAILY_BUCKETS_CACHE_PATH = join(DATA_DIR, 'daily-buckets-v2.json');
const QUOTA_CACHE_PATH = join(DATA_DIR, 'gemini-quota-cache.json');
const MAX_TRAJECTORY_BYTES = 32 * 1024 * 1024;

// 会话级增量缓存：key = logsDir -> { transcriptPath, trMtime, trSize, tmMtime, tmSize, hasCheckpointRow, modelMapVersion, buckets }
const dailySessionCache = new Map();
let dailyCacheLoaded = false;
let dailyBucketsInFlight = null;
// 按日期汇总缓存：key = startDate..endDate -> { ts, data }
const dailySummaryCache = new Map();
// 按天粒度的可复用缓存：key = dateKey -> { ts, totalAcc, sessionIds, models, slots2h }
const dailyDayCache = new Map();
let cachedAvailableDates = [];
// 并发去重锁：key = startDate..endDate -> Promise
const inFlightDailyPromises = new Map();
let inFlightWarmup = null;
// ListConversations 短期缓存：key = parentConvId -> { ts, stampKey, items }
const childRpcCache = new Map();
// Checkpoint RPC 缓存：key = convId -> { ts, stampKey, modelMapVersion, checkpointSteps }
const checkpointRpcCache = new Map();
const checkpointInFlight = new Map();
// GetCascadeTrajectoryGeneratorMetadata 合并缓存：key = convId -> { ts, stampKey, items, sessionMap }
const generatorTimingCache = new Map();
const generatorMetaInFlight = new Map();

// language_server RPC 并发限流（最多 2 路）、失败冷却熔断（20 秒）与静置停机阈值（10 分钟）
const LS_RPC_MAX_CONCURRENCY = 2;
const LS_RPC_COOLDOWN_MS = 20_000;
const IDLE_RPC_CUTOFF_MS = 10 * 60 * 1000;
let lsRpcActive = 0;
const lsRpcWaiters = [];
let lsRpcCooldownUntil = 0;

async function withLsRpcGuard(fn) {
  if (Date.now() < lsRpcCooldownUntil) {
    throw new Error('language_server rpc in cooldown');
  }
  if (lsRpcActive >= LS_RPC_MAX_CONCURRENCY) {
    await new Promise((resolve) => lsRpcWaiters.push(resolve));
    if (Date.now() < lsRpcCooldownUntil) {
      throw new Error('language_server rpc in cooldown');
    }
  }
  lsRpcActive += 1;
  try {
    const res = await fn();
    lsRpcCooldownUntil = 0;
    return res;
  } catch (err) {
    lsRpcCooldownUntil = Date.now() + LS_RPC_COOLDOWN_MS;
    throw err;
  } finally {
    lsRpcActive -= 1;
    const next = lsRpcWaiters.shift();
    if (next) next();
  }
}

let persistedModelMap = loadPersistedModelMap();
let modelMapVersion = 0;

function loadPersistedModelMap() {
  if (!existsSync(MODEL_MAP_PATH)) return {};
  try {
    const parsed = JSON.parse(readFileSync(MODEL_MAP_PATH, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...parsed };
    }
  } catch {
    // 忽略损坏的本地字典文件
  }
  return {};
}

function mergePersistedModelMap(learnedMap) {
  if (!learnedMap || typeof learnedMap !== 'object') return false;
  let changed = false;
  for (const [placeholder, responseModel] of Object.entries(learnedMap)) {
    if (!placeholder || !responseModel) continue;
    if (persistedModelMap[placeholder] !== responseModel) {
      persistedModelMap[placeholder] = responseModel;
      changed = true;
    }
  }
  if (changed) {
    modelMapVersion += 1;
    try {
      writeJsonAtomic(MODEL_MAP_PATH, persistedModelMap);
    } catch {
      // 持久化失败不影响内存字典生效
    }
  }
  return changed;
}

function lsServiceRequest(method, body, { timeoutMs = 2500, maxBytes = MAX_TRAJECTORY_BYTES } = {}) {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return Promise.reject(new Error('no language server address'));

  const base = new URL(addr.startsWith('http') ? addr : `http://${addr}`);
  const hostname = normalizeLsHostname(base.hostname);
  const data = JSON.stringify(body || {});
  const transport = base.protocol === 'https:' ? https : http;
  const loopback = isLoopbackHostname(hostname);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      fn(val);
    };
    const req = transport.request(
      {
        hostname,
        port: base.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(data),
        },
        timeout: timeoutMs,
        autoSelectFamily: true,
        rejectUnauthorized: !loopback,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            req.destroy(new Error(`${method}: response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => finish(reject, err));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish(reject, new Error(`${method}: HTTP ${res.statusCode}`));
            return;
          }
          try { finish(resolve, JSON.parse(text)); } catch (e) { finish(reject, e); }
        });
      },
    );
    const wallTimer = setTimeout(() => req.destroy(new Error(`${method}: deadline exceeded`)), timeoutMs + 1000);
    req.on('timeout', () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', (err) => finish(reject, err));
    req.end(data);
  });
}

async function fetchGeneratorMetadata(convId, { stampKey = '', minRefreshMs = 2000 } = {}) {
  const cached = generatorTimingCache.get(convId);
  if (cached) {
    const fileUnchanged = stampKey && cached.stampKey === stampKey && (cached.items.length > 0 || Date.now() - cached.ts < 15_000);
    if (fileUnchanged || Date.now() - cached.ts < minRefreshMs) {
      return { items: cached.items, sessionMap: cached.sessionMap || {} };
    }
  }
  if (generatorMetaInFlight.has(convId)) return generatorMetaInFlight.get(convId);

  const job = (async () => {
    try {
      const res = await withLsRpcGuard(() =>
        lsRequest('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: convId }),
      );
      const sessionMap = res ? parseGeneratorModelMap(res) : {};
      mergePersistedModelMap(sessionMap);

      const entries = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
      const items = [];
      for (const entry of entries) {
        const cm = entry?.chatModel;
        if (!cm) continue;
        const ttftMs = parseProtoDurationMs(cm.timeToFirstToken);
        const streamingMs = parseProtoDurationMs(cm.streamingDuration);
        const totalMs = (ttftMs ?? 0) + (streamingMs ?? 0);
        const retries = Array.isArray(cm.retryInfos) ? cm.retryInfos : [];
        const usage = cm.usage || (retries.length > 0 ? retries[retries.length - 1]?.usage : null);
        const stepIndices = Array.isArray(entry.stepIndices)
          ? entry.stepIndices.map(Number).filter(Number.isFinite)
          : [];
        items.push({
          stepIndices,
          ttftMs: ttftMs !== null && ttftMs > 0 ? ttftMs : null,
          streamingMs: streamingMs !== null && streamingMs > 0 ? streamingMs : null,
          totalMs: totalMs > 0 ? totalMs : null,
          inputTokens: Number(usage?.inputTokens) || 0,
          outputTokens: Number(usage?.outputTokens) || 0,
          cacheReadTokens: Number(usage?.cacheReadTokens) || 0,
        });
      }
      generatorTimingCache.set(convId, { ts: Date.now(), stampKey, items, sessionMap });
      return { items, sessionMap };
    } catch {
      const fallback = cached
        ? { items: cached.items, sessionMap: cached.sessionMap || {} }
        : { items: [], sessionMap: {} };
      generatorTimingCache.set(convId, { ts: Date.now(), stampKey, ...fallback });
      return fallback;
    } finally {
      generatorMetaInFlight.delete(convId);
    }
  })();

  generatorMetaInFlight.set(convId, job);
  return job;
}

async function fetchCheckpointStepsAndLearnModelMap(convId, { stampKey = '', ttlMs = 5000 } = {}) {
  const cached = checkpointRpcCache.get(convId);
  if (cached) {
    const fileUnchanged = stampKey && cached.stampKey === stampKey;
    if (fileUnchanged || Date.now() - cached.ts < ttlMs) {
      return cached.checkpointSteps;
    }
  }
  if (checkpointInFlight.has(convId)) return checkpointInFlight.get(convId);

  const job = (async () => {
    try {
      const [{ sessionMap }, trajRes] = await Promise.all([
        fetchGeneratorMetadata(convId, { stampKey }),
        withLsRpcGuard(() => lsServiceRequest('GetCascadeTrajectory', { cascadeId: convId })).catch(() => null),
      ]);
      const checkpointSteps = trajRes
        ? parseCheckpointSteps(trajRes, sessionMap, persistedModelMap)
        : (cached?.checkpointSteps || []);
      // 即使超时或失败也锁定当前 stampKey，直到文件下次变化再重试，避免死循环重拉
      checkpointRpcCache.set(convId, {
        ts: Date.now(),
        stampKey,
        checkpointSteps,
      });
      return checkpointSteps;
    } finally {
      checkpointInFlight.delete(convId);
    }
  })();

  checkpointInFlight.set(convId, job);
  return job;
}

function findAppDataDirs() {
  const dirs = [];
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) {
        dirs.push(appData);
      }
      break;
    }
  }
  const home = homedir();
  for (const name of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    const p = join(home, '.gemini', name);
    if (!dirs.includes(p) && existsSync(join(p, 'brain'))) {
      dirs.push(p);
    }
  }
  return dirs;
}

function resolveLogsDir(convId) {
  if (!convId || !ID_RE.test(convId)) return null;
  for (const appData of findAppDataDirs()) {
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    if (existsSync(logsDir)) return logsDir;
  }
  return null;
}

function resolveConvRootDir(convId) {
  if (!convId || !ID_RE.test(convId)) return null;
  for (const appData of findAppDataDirs()) {
    const dir = join(appData, 'brain', convId);
    if (existsSync(dir)) return dir;
  }
  return null;
}

function getFileStampKey(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

async function readSingleConversationTelemetry(convId) {
  const logsDir = resolveLogsDir(convId);
  if (!logsDir) return null;

  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const transcriptPath = existsSync(fullPath) ? fullPath : compactPath;
  const timingPath = join(logsDir, 'run_telemetry.jsonl');

  const transcriptRows = readJsonl(transcriptPath);
  const timingEvents = readJsonl(timingPath);

  let mtimeMs = 0;
  try { mtimeMs = Math.max(mtimeMs, statSync(transcriptPath).mtimeMs); } catch {}
  try { mtimeMs = Math.max(mtimeMs, statSync(timingPath).mtimeMs); } catch {}
  const stampKey = `${getFileStampKey(transcriptPath)}|${getFileStampKey(timingPath)}`;
  const isIdleSession = mtimeMs > 0 && (Date.now() - mtimeMs > IDLE_RPC_CUTOFF_MS);

  const hasCheckpointRow = transcriptRows.some((r) => r.type === 'CHECKPOINT');
  const checkpointSteps = hasCheckpointRow && !isIdleSession
    ? await fetchCheckpointStepsAndLearnModelMap(convId, { stampKey })
    : [];

  const parsed = parseRuns(transcriptRows, timingEvents, checkpointSteps);
  return { logsDir, transcriptRows, mtimeMs, stampKey, isIdleSession, parsed };
}

function extractSwarmMembers(convId) {
  const convDir = resolveConvRootDir(convId);
  if (!convDir) return [];
  const membersPath = join(convDir, '.system_generated', 'swarm', 'members.json');
  if (!existsSync(membersPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(membersPath, 'utf-8'));
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.members)
        ? raw.members
        : raw && typeof raw === 'object'
          ? Object.entries(raw).map(([name, val]) => ({ name, ...(typeof val === 'object' ? val : {}) }))
          : [];
    const out = [];
    for (const m of list) {
      const cid = m?.conversationId || m?.conversation_id || m?.id;
      if (cid && ID_RE.test(cid) && cid !== convId) {
        const label = m.name || m.role || 'worker';
        out.push({ conversationId: cid, kind: 'swarm', label: String(label) });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const s = val.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed.trim() : s;
    } catch {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function extractSubagentsFromTranscript(convId, transcriptRows) {
  const pendingInvocations = [];
  let lastLabel = '';
  const found = [];
  const seen = new Set();

  for (const row of transcriptRows) {
    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        if (tc?.name === 'invoke_subagent') {
          const args = tc.args || {};
          const role = unquoteArg(args.Role || args.role);
          const typeName = unquoteArg(args.TypeName || args.type_name);
          const label = role || typeName || '';
          pendingInvocations.push(label);
          if (label) lastLabel = label;
        }
      }
    }
    if (typeof row.content === 'string' && (row.content.includes('conversationId') || row.content.includes('conversation_id'))) {
      const matches = row.content.matchAll(/["']?(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f-]{12,})["']?/gi);
      for (const m of matches) {
        const cid = m[1];
        if (!cid || cid === convId || seen.has(cid)) continue;
        seen.add(cid);
        const queued = pendingInvocations.length > 0 ? pendingInvocations.shift() : '';
        const label = queued || lastLabel || 'subagent';
        found.push({ conversationId: cid, kind: 'subagent', label });
      }
    }
  }
  return found;
}

async function fetchChildConversationsViaRpc(convId, stampKey = '') {
  const cached = childRpcCache.get(convId);
  if (cached && ((stampKey && cached.stampKey === stampKey && Date.now() - cached.ts < 30_000) || Date.now() - cached.ts < 5000)) {
    return cached.items;
  }

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return [];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ parentConversationId: convId, pageSize: 100, includeArchived: true }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const json = await res.json();
    const items = Array.isArray(json?.conversations)
      ? json.conversations
          .filter((c) => c?.id && ID_RE.test(c.id) && c.id !== convId)
          .map((c) => ({
            conversationId: c.id,
            kind: 'child',
            label: c.annotations?.title || c.state?.summary || 'subagent',
          }))
      : [];
    childRpcCache.set(convId, { ts: Date.now(), stampKey, items });
    return items;
  } catch {
    return [];
  }
}

function parseProtoDurationMs(val) {
  if (typeof val !== 'string' || !val) return null;
  const secs = Number.parseFloat(val.replace(/s$/i, ''));
  if (!Number.isFinite(secs) || secs < 0) return null;
  return Math.round(secs * 1000);
}

async function fetchGeneratorTimingViaRpc(convId, stampKey = '') {
  const { items } = await fetchGeneratorMetadata(convId, { stampKey });
  return items;
}

function enrichRunsWithRpcTiming(runs, rpcTimings) {
  if (!Array.isArray(runs) || runs.length === 0 || !Array.isArray(rpcTimings) || rpcTimings.length === 0) {
    return;
  }
  const allSteps = [];
  for (const r of runs) {
    for (const s of (r.steps || [])) {
      allSteps.push(s);
    }
  }
  const matchedSteps = new Set();

  for (const item of rpcTimings) {
    let target = null;
    if (item.stepIndices.length > 0) {
      target = allSteps.find((s) => !matchedSteps.has(s) && s.stepIndex !== null && item.stepIndices.includes(s.stepIndex));
    }
    if (!target && (item.inputTokens > 0 || item.outputTokens > 0 || item.cacheReadTokens > 0)) {
      target = allSteps.find(
        (s) =>
          !matchedSteps.has(s) &&
          s.inputTokens === item.inputTokens &&
          s.outputTokens === item.outputTokens &&
          s.cacheReadTokens === item.cacheReadTokens,
      );
    }
    if (!target) continue;
    matchedSteps.add(target);
    if (item.ttftMs !== null) {
      target.ttftMs = item.ttftMs;
    }
    if (item.streamingMs !== null) {
      target.streamingMs = item.streamingMs;
    }
    if (target.latencyMs === null && item.totalMs !== null) {
      target.latencyMs = item.totalMs;
      target.tps = item.totalMs > 0
        ? Number(((target.outputTokens / item.totalMs) * 1000).toFixed(1))
        : null;
    }
    const genMs = target.streamingMs ?? (
      target.latencyMs !== null && target.ttftMs !== null && target.latencyMs > target.ttftMs
        ? target.latencyMs - target.ttftMs
        : null
    );
    if (genMs !== null && genMs > 0) {
      target.streamingMs = genMs;
      target.genTps = Number(((target.outputTokens / genMs) * 1000).toFixed(1));
    }
  }

  for (const r of runs) {
    let timedSteps = 0;
    let timedMs = 0;
    let timedOutputTokens = 0;
    let ttftSteps = 0;
    let ttftSumMs = 0;
    for (const s of (r.steps || [])) {
      if (s.latencyMs !== null && s.latencyMs > 0) {
        timedSteps += 1;
        timedMs += s.latencyMs;
        timedOutputTokens += s.outputTokens || 0;
      }
      if (s.ttftMs !== null && s.ttftMs !== undefined && s.ttftMs > 0) {
        ttftSteps += 1;
        ttftSumMs += s.ttftMs;
      }
    }
    r.timedSteps = timedSteps;
    r.avgLatencyMs = timedSteps > 0 ? Math.round(timedMs / timedSteps) : null;
    r.effectiveTps = timedMs > 0 ? Number(((timedOutputTokens / timedMs) * 1000).toFixed(1)) : null;
    r.ttftSteps = ttftSteps;
    r.avgTtftMs = ttftSteps > 0 ? Math.round(ttftSumMs / ttftSteps) : null;
  }
}

function summarizeRunsList(runs) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let timedSteps = 0;
  let timedMs = 0;
  let timedOutputTokens = 0;
  let ttftSteps = 0;
  let ttftSumMs = 0;
  let costUsd = 0;
  let hasPricedStep = false;
  let stepCount = 0;
  let isRunning = false;
  const modelMap = new Map();

  for (const r of runs) {
    stepCount += r.stepCount || 0;
    inputTokens += r.inputTokens || 0;
    outputTokens += r.outputTokens || 0;
    cacheReadTokens += r.cacheReadTokens || 0;
    if (r.costUsd !== null && r.costUsd !== undefined) {
      costUsd += r.costUsd;
      hasPricedStep = true;
    }
    if (r.isRunning) isRunning = true;
    for (const s of (r.steps || [])) {
      if (s.latencyMs !== null && s.latencyMs > 0) {
        timedSteps += 1;
        timedMs += s.latencyMs;
        timedOutputTokens += s.outputTokens || 0;
      }
      if (s.ttftMs !== null && s.ttftMs !== undefined && s.ttftMs > 0) {
        ttftSteps += 1;
        ttftSumMs += s.ttftMs;
      }
      const modelKey = s.baseModel || s.model || 'unknown';
      let mAcc = modelMap.get(modelKey);
      if (!mAcc) {
        mAcc = {
          model: modelKey,
          displayName: s.displayName || formatModelDisplayName(modelKey),
          stepCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          timedSteps: 0,
          timedMs: 0,
          timedOutputTokens: 0,
          ttftSteps: 0,
          ttftSumMs: 0,
          costUsd: 0,
          hasPricedStep: false,
        };
        modelMap.set(modelKey, mAcc);
      }
      mAcc.stepCount += 1;
      mAcc.inputTokens += s.inputTokens || 0;
      mAcc.outputTokens += s.outputTokens || 0;
      mAcc.cacheReadTokens += s.cacheReadTokens || 0;
      if (s.latencyMs !== null && s.latencyMs > 0) {
        mAcc.timedSteps += 1;
        mAcc.timedMs += s.latencyMs;
        mAcc.timedOutputTokens += s.outputTokens || 0;
      }
      if (s.ttftMs !== null && s.ttftMs !== undefined && s.ttftMs > 0) {
        mAcc.ttftSteps += 1;
        mAcc.ttftSumMs += s.ttftMs;
      }
      if (s.costUsd !== null && s.costUsd !== undefined) {
        mAcc.costUsd += s.costUsd;
        mAcc.hasPricedStep = true;
      }
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  const cacheDenom = inputTokens + cacheReadTokens;
  const modelBreakdown = Array.from(modelMap.values())
    .map((m) => {
      const mTotal = m.inputTokens + m.outputTokens + m.cacheReadTokens;
      const mCacheDenom = m.inputTokens + m.cacheReadTokens;
      return {
        model: m.model,
        displayName: m.displayName,
        stepCount: m.stepCount,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        totalTokens: mTotal,
        cacheHitRate: mCacheDenom > 0 ? Number(((m.cacheReadTokens / mCacheDenom) * 100).toFixed(1)) : 0,
        avgLatencyMs: m.timedSteps > 0 ? Math.round(m.timedMs / m.timedSteps) : null,
        avgTtftMs: m.ttftSteps > 0 ? Math.round(m.ttftSumMs / m.ttftSteps) : null,
        effectiveTps: m.timedMs > 0 ? Number(((m.timedOutputTokens / m.timedMs) * 1000).toFixed(1)) : null,
        costUsd: m.hasPricedStep ? m.costUsd : null,
      };
    })
    .sort((a, b) => {
      const costDiff = (b.costUsd ?? -1) - (a.costUsd ?? -1);
      if (costDiff !== 0) return costDiff;
      return b.totalTokens - a.totalTokens;
    });

  return {
    stepCount,
    timedSteps,
    avgLatencyMs: timedSteps > 0 ? Math.round(timedMs / timedSteps) : null,
    ttftSteps,
    avgTtftMs: ttftSteps > 0 ? Math.round(ttftSumMs / ttftSteps) : null,
    effectiveTps: timedMs > 0 ? Number(((timedOutputTokens / timedMs) * 1000).toFixed(1)) : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens,
    cacheHitRate: cacheDenom > 0 ? Number(((cacheReadTokens / cacheDenom) * 100).toFixed(1)) : 0,
    costUsd: hasPricedStep ? costUsd : null,
    isRunning,
    modelBreakdown,
  };
}

function listAllConversationLogsDirs() {
  const seen = new Set();
  const result = [];
  for (const appData of findAppDataDirs()) {
    const brainDir = join(appData, 'brain');
    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ID_RE.test(ent.name) || seen.has(ent.name)) continue;
      const logsDir = join(brainDir, ent.name, '.system_generated', 'logs');
      if (existsSync(logsDir)) {
        seen.add(ent.name);
        result.push({ convId: ent.name, logsDir });
      }
    }
  }
  return result;
}

function getFileStamp(path) {
  if (!existsSync(path)) return { mtimeMs: 0, size: 0, exists: false };
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size, exists: true };
  } catch {
    return { mtimeMs: 0, size: 0, exists: false };
  }
}

async function getSessionDailyBuckets(convId, logsDir) {
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  // 每日汇总仅需步骤时间戳、模型与 token，优先读轻量 transcript.jsonl 避免大文件卡顿
  const transcriptPath = existsSync(compactPath) ? compactPath : fullPath;
  const timingPath = join(logsDir, 'run_telemetry.jsonl');

  const trStamp = getFileStamp(transcriptPath);
  if (!trStamp.exists) return null;
  const tmStamp = getFileStamp(timingPath);

  const cached = dailySessionCache.get(logsDir);
  if (
    cached &&
    cached.transcriptPath === transcriptPath &&
    cached.trMtime === trStamp.mtimeMs &&
    cached.trSize === trStamp.size &&
    cached.tmMtime === tmStamp.mtimeMs &&
    cached.tmSize === tmStamp.size
  ) {
    return { buckets: cached.buckets, stampKey: `${trStamp.mtimeMs}:${trStamp.size}:${tmStamp.mtimeMs}:${tmStamp.size}` };
  }

  const stampKey = `${trStamp.mtimeMs}:${trStamp.size}|${tmStamp.mtimeMs}:${tmStamp.size}`;
  const lastMtime = Math.max(trStamp.mtimeMs, tmStamp.mtimeMs);
  const isIdle = lastMtime > 0 && (Date.now() - lastMtime > IDLE_RPC_CUTOFF_MS);
  const transcriptRows = readJsonl(transcriptPath);
  const timingEvents = readJsonl(timingPath);
  const hasCheckpointRow = transcriptRows.some((r) => r.type === 'CHECKPOINT');
  const checkpointSteps = hasCheckpointRow && !isIdle
    ? await fetchCheckpointStepsAndLearnModelMap(convId, { stampKey, ttlMs: 30_000 })
    : [];

  const buckets = buildSessionDailyBuckets(transcriptRows, timingEvents, checkpointSteps);
  dailySessionCache.set(logsDir, {
    transcriptPath,
    trMtime: trStamp.mtimeMs,
    trSize: trStamp.size,
    tmMtime: tmStamp.mtimeMs,
    tmSize: tmStamp.size,
    hasCheckpointRow,
    buckets,
  });
  return { buckets, stampKey: `${trStamp.mtimeMs}:${trStamp.size}:${tmStamp.mtimeMs}:${tmStamp.size}` };
}

function finalizeMetrics(acc, sessionCount) {
  const totalTokens = acc.inputTokens + acc.outputTokens + acc.cacheReadTokens;
  const cacheDenom = acc.inputTokens + acc.cacheReadTokens;
  const cacheHitRate = cacheDenom > 0
    ? Number(((acc.cacheReadTokens / cacheDenom) * 100).toFixed(1))
    : 0;
  const avgLatencyMs = acc.timedSteps > 0 ? Math.round(acc.timedMs / acc.timedSteps) : null;
  const effectiveTps = acc.timedMs > 0
    ? Number(((acc.timedOutputTokens / acc.timedMs) * 1000).toFixed(1))
    : null;
  return {
    sessionCount,
    stepCount: acc.stepCount,
    timedSteps: acc.timedSteps,
    avgLatencyMs,
    effectiveTps,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    totalTokens,
    cacheHitRate,
    costUsd: acc.hasPricedStep ? acc.costUsd : null,
  };
}

function createDailyAcc() {
  return {
    stepCount: 0,
    timedSteps: 0,
    timedMs: 0,
    timedOutputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    hasPricedStep: false,
  };
}

function mergeMetricInto(target, src) {
  target.stepCount += src.stepCount || 0;
  target.timedSteps += src.timedSteps || 0;
  target.timedMs += src.timedMs || 0;
  target.timedOutputTokens += src.timedOutputTokens || 0;
  target.inputTokens += src.inputTokens || 0;
  target.outputTokens += src.outputTokens || 0;
  target.cacheReadTokens += src.cacheReadTokens || 0;
  if (src.hasPricedStep) {
    target.costUsd += src.costUsd || 0;
    target.hasPricedStep = true;
  }
}

function enumerateDateRange(startDate, endDate) {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  const diffDays = Math.min(1825, Math.max(0, Math.round((endUtc - startUtc) / 86_400_000)));
  const dates = [];
  for (let i = 0; i <= diffDays; i++) {
    const dt = new Date(startUtc + i * 86_400_000);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
  }
  return dates;
}

function buildTrendBucketsSkeleton(dateList) {
  const days = dateList.length;
  const buckets = [];
  const lookup = new Map();

  // 1~6 天：按 2h / 4h / 6h / 8h / 10h / 12h 划分，固定 <= 12 个桶
  if (days <= 6) {
    const slotSize2h = days; // 每个桶包含的 2h 槽数量
    const hourStep = slotSize2h * 2; // 2, 4, 6, 8, 10, 12 小时
    const totalBuckets = 12;
    const granularity = `${hourStep}h`;

    let prevDateIdx = -1;
    for (let bi = 0; bi < totalBuckets; bi++) {
      const startTotalH = bi * hourStep;
      const endTotalH = startTotalH + hourStep;
      const startDayIdx = Math.min(days - 1, Math.floor(startTotalH / 24));
      const startH = startTotalH % 24;
      const endDayIdx = Math.min(days - 1, Math.floor((endTotalH - 1) / 24));
      const endH = endTotalH % 24 === 0 ? 24 : endTotalH % 24;
      const startMmdd = dateList[startDayIdx].slice(5).replace('-', '/');
      const endMmdd = dateList[endDayIdx].slice(5).replace('-', '/');
      const startHm = `${String(startH).padStart(2, '0')}:00`;
      const endHm = `${String(endH).padStart(2, '0')}:00`;

      const label = days === 1
        ? startHm
        : (startDayIdx !== prevDateIdx ? `${startMmdd} ${String(startH).padStart(2, '0')}h` : `${String(startH).padStart(2, '0')}h`);
      prevDateIdx = startDayIdx;

      const tooltipLabel = days === 1
        ? `${startHm}-${endHm}`
        : (startDayIdx === endDayIdx
            ? `${startMmdd} ${startHm}-${endHm}`
            : `${startMmdd} ${startHm} ~ ${endMmdd} ${endHm}`);

      buckets.push({
        key: `${dateList[0]}#${bi}`,
        label,
        tooltipLabel,
        acc: createDailyAcc(),
        sessionIds: new Set(),
      });
    }

    for (let di = 0; di < days; di++) {
      lookup.set(dateList[di], di);
    }
    return { granularity, buckets, lookup, mode: 'subday', slotSize2h };
  }

  // > 6 天：按 1天 / 2天 / 3天 / 4天 / 5天 / 6天 / 1周 / 2周 / 30天... 阶梯递增，确保桶数 <= 12
  const DAY_STEPS = [1, 2, 3, 4, 5, 6, 7, 14, 30, 60, 90, 180, 365];
  const groupDays = DAY_STEPS.find((g) => Math.ceil(days / g) <= 12) || Math.ceil(days / 12);
  const granularity = `${groupDays}d`;
  for (let i = 0; i < days; i += groupDays) {
    const slice = dateList.slice(i, i + groupDays);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const fmtShort = (s) => (days > 180 ? s.slice(2).replaceAll('-', '/') : s.slice(5).replace('-', '/'));
    const label = fmtShort(first);
    const tooltipLabel = first === last ? first : `${first} ~ ${last}`;
    const b = {
      key: `${first}..${last}`,
      label,
      tooltipLabel,
      acc: createDailyAcc(),
      sessionIds: new Set(),
    };
    buckets.push(b);
    for (const d of slice) {
      lookup.set(d, b);
    }
  }
  return { granularity, buckets, lookup, mode: 'multiday' };
}

function loadDailySessionCacheFromDisk() {
  if (dailyCacheLoaded) return;
  dailyCacheLoaded = true;
  if (!existsSync(DAILY_BUCKETS_CACHE_PATH)) return;
  try {
    const raw = JSON.parse(readFileSync(DAILY_BUCKETS_CACHE_PATH, 'utf-8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && v.buckets) {
          dailySessionCache.set(k, v);
        }
      }
    }
  } catch {
    // 忽略损坏的每日缓存文件
  }
}

function saveDailySessionCacheToDisk() {
  try {
    const out = {};
    for (const [k, v] of dailySessionCache.entries()) {
      out[k] = v;
    }
    writeJsonAtomic(DAILY_BUCKETS_CACHE_PATH, out);
  } catch {
    // 忽略磁盘缓存写入失败
  }
}

async function ensureAllSessionBuckets() {
  loadDailySessionCacheFromDisk();
  if (dailyBucketsInFlight) return dailyBucketsInFlight;

  dailyBucketsInFlight = (async () => {
    const allDirs = listAllConversationLogsDirs();
    const BATCH_SIZE = 16;
    const bucketResults = [];
    let updatedCount = 0;

    for (let i = 0; i < allDirs.length; i += BATCH_SIZE) {
      const batch = allDirs.slice(i, i + BATCH_SIZE);
      const resolved = await Promise.all(
        batch.map(async ({ convId, logsDir }) => {
          const prev = dailySessionCache.get(logsDir);
          const res = await getSessionDailyBuckets(convId, logsDir);
          const cur = dailySessionCache.get(logsDir);
          if (cur && cur !== prev) {
            updatedCount += 1;
            for (const d of Object.keys(prev?.buckets || {})) dailyDayCache.delete(d);
            for (const d of Object.keys(cur.buckets || {})) dailyDayCache.delete(d);
          }
          return {
            convId,
            buckets: res ? res.buckets : null,
          };
        }),
      );
      bucketResults.push(...resolved);
    }

    if (updatedCount > 0) {
      saveDailySessionCacheToDisk();
      dailySummaryCache.clear();
    }
    return bucketResults;
  })();

  try {
    return await dailyBucketsInFlight;
  } finally {
    dailyBucketsInFlight = null;
  }
}

function buildDayCacheEntries(dateKeys, bucketResults, today) {
  const targetSet = new Set(dateKeys);
  const perDay = new Map();
  for (const d of dateKeys) {
    perDay.set(d, {
      ts: Date.now(),
      totalAcc: createDailyAcc(),
      sessionIds: new Set(),
      models: new Map(),
      slots2h: new Map(),
    });
  }
  const availableDatesSet = new Set();

  for (const { convId, buckets } of bucketResults) {
    if (!buckets) continue;
    for (const d of Object.keys(buckets)) {
      availableDatesSet.add(d);
      if (!targetSet.has(d)) continue;
      const dayBucket = buckets[d];
      const dayModels = dayBucket.models || dayBucket;
      const daySlots2h = dayBucket.slots2h || null;
      const entry = perDay.get(d);
      entry.sessionIds.add(convId);

      for (const [model, m] of Object.entries(dayModels)) {
        mergeMetricInto(entry.totalAcc, m);
        if (!entry.models.has(model)) {
          entry.models.set(model, {
            acc: createDailyAcc(),
            sessionIds: new Set(),
            thinkingLevels: new Set(),
          });
        }
        const me = entry.models.get(model);
        me.sessionIds.add(convId);
        for (const lv of (m.thinkingLevels || [])) me.thinkingLevels.add(lv);
        mergeMetricInto(me.acc, m);
      }

      if (daySlots2h) {
        for (const [slotStr, sAcc] of Object.entries(daySlots2h)) {
          const slotIdx = Number(slotStr);
          if (!entry.slots2h.has(slotIdx)) {
            entry.slots2h.set(slotIdx, { acc: createDailyAcc(), sessionIds: new Set() });
          }
          const se = entry.slots2h.get(slotIdx);
          se.sessionIds.add(convId);
          mergeMetricInto(se.acc, sAcc);
        }
      }
    }
  }

  cachedAvailableDates = Array.from(availableDatesSet).sort().reverse();
  for (const [d, entry] of perDay.entries()) {
    dailyDayCache.set(d, entry);
  }
}

async function computeDailySummary(startDate, endDate) {
  const today = toLocalDateKey(new Date().toISOString());
  const cacheKey = `${startDate}..${endDate}`;
  const cachedSummary = dailySummaryCache.get(cacheKey);
  // 历史范围命中缓存直接返回，包含今日时保留 1.5s 缓存避免重复聚合
  const ttlMs = endDate < today ? 300_000 : 1500;
  if (cachedSummary && Date.now() - cachedSummary.ts < ttlMs) {
    return cachedSummary.data;
  }

  if (inFlightDailyPromises.has(cacheKey)) {
    return await inFlightDailyPromises.get(cacheKey);
  }

  const job = (async () => {
    const dateList = enumerateDateRange(startDate, endDate);
    const now = Date.now();
    const missingDates = [];
    for (const d of dateList) {
      const dc = dailyDayCache.get(d);
      if (!dc || (d >= today && now - dc.ts >= 1500)) {
        missingDates.push(d);
      }
    }

    if (missingDates.length > 0) {
      const bucketResults = await ensureAllSessionBuckets();
      const rebuildNow = Date.now();
      const datesToBuild = dateList.filter((d) => {
        const dc = dailyDayCache.get(d);
        return !dc || (d >= today && rebuildNow - dc.ts >= 1500);
      });
      if (datesToBuild.length > 0) {
        buildDayCacheEntries(datesToBuild, bucketResults, today);
      }
    }

    const trendPlan = buildTrendBucketsSkeleton(dateList);
    const totalAcc = createDailyAcc();
    const sessionIdsForRange = new Set();
    const modelMap = new Map();

    for (const dateKey of dateList) {
      const dayEntry = dailyDayCache.get(dateKey);
      if (!dayEntry) continue;

      mergeMetricInto(totalAcc, dayEntry.totalAcc);
      for (const sid of dayEntry.sessionIds) {
        sessionIdsForRange.add(sid);
      }
      for (const [model, me] of dayEntry.models.entries()) {
        if (!modelMap.has(model)) {
          modelMap.set(model, {
            acc: createDailyAcc(),
            sessionIds: new Set(),
            thinkingLevels: new Set(),
          });
        }
        const targetMe = modelMap.get(model);
        mergeMetricInto(targetMe.acc, me.acc);
        for (const sid of me.sessionIds) targetMe.sessionIds.add(sid);
        for (const lv of me.thinkingLevels) targetMe.thinkingLevels.add(lv);
      }

      if (trendPlan.mode === 'subday') {
        const dayIdx = trendPlan.lookup.get(dateKey);
        if (dayIdx !== undefined) {
          for (const [slotIdx, se] of dayEntry.slots2h.entries()) {
            const globalSlot2h = dayIdx * 12 + slotIdx;
            const targetIdx = Math.floor(globalSlot2h / trendPlan.slotSize2h);
            const targetBucket = trendPlan.buckets[targetIdx];
            if (targetBucket) {
              for (const sid of se.sessionIds) targetBucket.sessionIds.add(sid);
              mergeMetricInto(targetBucket.acc, se.acc);
            }
          }
        }
      } else {
        const targetBucket = trendPlan.lookup.get(dateKey);
        if (targetBucket) {
          for (const sid of dayEntry.sessionIds) targetBucket.sessionIds.add(sid);
          mergeMetricInto(targetBucket.acc, dayEntry.totalAcc);
        }
      }
    }

    const models = Array.from(modelMap.entries())
      .map(([model, { acc, sessionIds, thinkingLevels }]) => ({
        model,
        displayName: formatModelDisplayName(model),
        thinkingLevels: Array.from(thinkingLevels),
        ...finalizeMetrics(acc, sessionIds.size),
      }))
      .sort((a, b) => {
        const costDiff = (b.costUsd ?? -1) - (a.costUsd ?? -1);
        if (costDiff !== 0) return costDiff;
        return b.totalTokens - a.totalTokens;
      });

    const trendBuckets = trendPlan.buckets.map((b) => ({
      key: b.key,
      label: b.label,
      tooltipLabel: b.tooltipLabel,
      ...finalizeMetrics(b.acc, b.sessionIds.size),
    }));

    const availableDates = cachedAvailableDates;
    const result = {
      date: endDate,
      startDate,
      endDate,
      days: dateList.length,
      availableDates,
      earliestDate: availableDates.length > 0 ? availableDates[availableDates.length - 1] : today,
      summary: finalizeMetrics(totalAcc, sessionIdsForRange.size),
      models,
      trendGranularity: trendPlan.granularity,
      trendBuckets,
    };
    dailySummaryCache.set(cacheKey, { ts: Date.now(), data: result });
    return result;
  })();

  inFlightDailyPromises.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlightDailyPromises.delete(cacheKey);
  }
}

function detectSystemLang() {
  let raw = '';
  try {
    if (process.platform === 'darwin') {
      const langs = execFileSync('defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 1000 });
      const m = langs.match(/"([^"]+)"/) || langs.match(/^\s*([a-zA-Z0-9_-]+)/m);
      raw = m ? m[1] : '';
      if (!raw) {
        raw = execFileSync('defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8', timeout: 1000 }).trim();
      }
    } else if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKCU\\Control Panel\\International', '/v', 'LocaleName'], { encoding: 'utf8', timeout: 1000 });
      const m = out.match(/LocaleName\s+REG_SZ\s+(\S+)/i);
      raw = m ? m[1] : '';
    }
  } catch {
    // 忽略读取系统语言异常，回退环境变量
  }
  if (!raw) {
    const envLang = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
    if (envLang && !/^(C|POSIX)(\.|$)/i.test(envLang)) raw = envLang;
  }
  if (!raw) {
    raw = Intl.DateTimeFormat().resolvedOptions().locale || 'en';
  }
  return /^zh\b/i.test(raw) ? 'zh' : 'en';
}

const SYSTEM_LANG = detectSystemLang();

function serveHtml(filename) {
  const html = readFileSync(join(__dirname, filename), 'utf-8')
    .replace('<head>', `<head><script>window.__RT_SYSTEM_LANG__=${JSON.stringify(SYSTEM_LANG)};</script>`);
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
}

const app = new SidecarApp();

app.page('/', () => serveHtml('index.html'));

app.api('/api/telemetry', async (data) => {
  const convId = data.conversationId || app.config.conversationId || '';
  if (!convId || !ID_RE.test(convId)) {
    return { conversationId: convId || null, found: false, runs: [], children: [] };
  }

  const mainData = await readSingleConversationTelemetry(convId);
  if (!mainData) {
    return { conversationId: convId, found: false, runs: [], children: [] };
  }
  ensureConvWatcher(convId, mainData.logsDir);

  // 发现关联的 Swarm / Subagent 子会话（本地文件 + 活跃时 RPC 兜底）
  const childMap = new Map();
  for (const item of extractSwarmMembers(convId)) {
    childMap.set(item.conversationId, item);
  }
  for (const item of extractSubagentsFromTranscript(convId, mainData.transcriptRows)) {
    if (!childMap.has(item.conversationId)) childMap.set(item.conversationId, item);
  }
  if (!mainData.isIdleSession) {
    for (const item of await fetchChildConversationsViaRpc(convId, mainData.stampKey)) {
      const existing = childMap.get(item.conversationId);
      if (!existing) {
        childMap.set(item.conversationId, item);
      } else if ((!existing.label || existing.label === 'subagent') && item.label && item.label !== 'subagent') {
        existing.label = item.label;
      }
    }
  }

  // 并行拉取活跃主/子会话的真实 TTFT（静置超过 10 分钟或文件未变时不打 RPC）
  const mainTimingPromise = mainData.isIdleSession
    ? Promise.resolve([])
    : fetchGeneratorTimingViaRpc(convId, mainData.stampKey);
  const rawChildren = await Promise.all(
    Array.from(childMap.values()).map(async (meta) => ({
      meta,
      childData: await readSingleConversationTelemetry(meta.conversationId),
    })),
  );
  const childEntries = rawChildren.filter((x) => x.childData && x.childData.parsed.runs.length > 0);
  watchExtraDirsForConv(convId, childEntries.map((x) => x.childData.logsDir));

  const [mainRpcTimings, ...childRpcTimings] = await Promise.all([
    mainTimingPromise,
    ...childEntries.map((x) => (
      x.childData.isIdleSession
        ? Promise.resolve([])
        : fetchGeneratorTimingViaRpc(x.meta.conversationId, x.childData.stampKey)
    )),
  ]);
  enrichRunsWithRpcTiming(mainData.parsed.runs, mainRpcTimings);

  let maxMtime = mainData.mtimeMs;
  const children = [];
  for (let i = 0; i < childEntries.length; i++) {
    const { meta, childData } = childEntries[i];
    enrichRunsWithRpcTiming(childData.parsed.runs, childRpcTimings[i]);
    maxMtime = Math.max(maxMtime, childData.mtimeMs);
    children.push({
      conversationId: meta.conversationId,
      kind: meta.kind,
      label: meta.label,
      runs: childData.parsed.runs,
      summary: summarizeRunsList(childData.parsed.runs),
    });
  }

  const allRuns = [
    ...mainData.parsed.runs,
    ...children.flatMap((c) => c.runs),
  ];

  return {
    conversationId: convId,
    found: true,
    updatedAt: maxMtime || Date.now(),
    ...mainData.parsed,
    mainSummary: summarizeRunsList(mainData.parsed.runs),
    subagentsSummary: summarizeRunsList(children.flatMap((c) => c.runs)),
    combinedSummary: summarizeRunsList(allRuns),
    children,
  };
}, 'GET');

app.api('/api/daily/warmup', async () => {
  const today = toLocalDateKey(new Date().toISOString());
  if (inFlightWarmup) return await inFlightWarmup;
  inFlightWarmup = (async () => {
    const bucketResults = await ensureAllSessionBuckets();
    const allDates = new Set([today]);
    for (const { buckets } of bucketResults) {
      if (!buckets) continue;
      for (const d of Object.keys(buckets)) allDates.add(d);
    }
    buildDayCacheEntries(Array.from(allDates), bucketResults, today);
    const todayData = await computeDailySummary(today, today);
    return { ok: true, todayData };
  })();
  try {
    return await inFlightWarmup;
  } finally {
    inFlightWarmup = null;
  }
}, 'GET');

app.api('/api/daily', async (data) => {
  const today = toLocalDateKey(new Date().toISOString());
  const rawStart = typeof data.startDate === 'string' && DATE_RE.test(data.startDate)
    ? data.startDate
    : (typeof data.date === 'string' && DATE_RE.test(data.date) ? data.date : today);
  const rawEnd = typeof data.endDate === 'string' && DATE_RE.test(data.endDate)
    ? data.endDate
    : rawStart;
  const endDate = rawEnd > today ? today : rawEnd;
  const startDate = rawStart > endDate ? endDate : rawStart;
  return await computeDailySummary(startDate, endDate);
}, 'GET');

app.page('/context.html', () => serveHtml('context.html'));

app.api('/api/report', async (data) => {
  try {
    return await getContextReport(data.conversationId || app.config.conversationId, data.workspace);
  } catch (err) {
    return { error: 'failed', message: err.message };
  }
}, 'POST');

app.api('/api/task-log', async (data) => {
  try {
    return await getTaskLog(data?.conversationId || app.config.conversationId, data?.stepIdx);
  } catch (err) {
    return { error: 'failed', message: err.message };
  }
}, 'POST');

const convWatchers = new Map();

function bumpConvWatcher(entry) {
  if (!entry) return;
  if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = null;
    entry.version += 1;
    for (const wake of entry.waiters) wake(true);
    entry.waiters.clear();
  }, 120);
}

function attachDirWatch(entry, dir) {
  if (!entry || !dir || entry.watchedDirs.has(dir) || !existsSync(dir)) return;
  try {
    const w = watch(dir, { persistent: false }, () => bumpConvWatcher(entry));
    w.on('error', () => {});
    entry.watchedDirs.set(dir, w);
  } catch {
    // 忽略单个目录监听失败
  }
}

function ensureConvWatcher(convId, logsDir) {
  if (!convId || !logsDir || !existsSync(logsDir)) return null;
  const existing = convWatchers.get(convId);
  if (existing) {
    existing.lastUsedAt = Date.now();
    attachDirWatch(existing, logsDir);
    return existing;
  }
  const entry = {
    convId,
    logsDir,
    version: 1,
    waiters: new Set(),
    debounceTimer: null,
    watchedDirs: new Map(),
    lastUsedAt: Date.now(),
  };
  attachDirWatch(entry, logsDir);
  convWatchers.set(convId, entry);
  return entry;
}

function watchExtraDirsForConv(convId, dirs) {
  const entry = convWatchers.get(convId);
  if (!entry || !Array.isArray(dirs)) return;
  for (const d of dirs) attachDirWatch(entry, d);
}

setInterval(() => {
  const now = Date.now();
  for (const [cid, entry] of convWatchers.entries()) {
    if (entry.waiters.size === 0 && now - entry.lastUsedAt > 60_000) {
      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
      for (const w of entry.watchedDirs.values()) {
        try { w.close(); } catch {}
      }
      entry.watchedDirs.clear();
      convWatchers.delete(cid);
    }
  }
}, 30_000).unref();

app.api('/api/events', async (data) => {
  const convId = data.conversationId || app.config.conversationId || '';
  const since = Number(data.since) || 0;
  if (!convId || !ID_RE.test(convId)) {
    await new Promise((r) => setTimeout(r, 5000));
    return { version: since, changed: false };
  }
  let logsDir = resolveLogsDir(convId);
  if (!logsDir) {
    // 新建会话日志目录尚未创建时等待 2s，避免前端空转死循环
    await new Promise((r) => setTimeout(r, 2000));
    logsDir = resolveLogsDir(convId);
    if (!logsDir) return { version: since, changed: false };
    ensureConvWatcher(convId, logsDir);
    return { version: since + 1, changed: true };
  }
  const entry = ensureConvWatcher(convId, logsDir);
  if (!entry) {
    await new Promise((r) => setTimeout(r, 2000));
    return { version: since, changed: false };
  }
  entry.lastUsedAt = Date.now();
  if (entry.version > since) {
    return { version: entry.version, changed: true };
  }
  const changed = await new Promise((resolve) => {
    let done = false;
    const finish = (flag) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      entry.waiters.delete(finish);
      resolve(flag);
    };
    const timer = setTimeout(() => finish(false), 25_000);
    entry.waiters.add(finish);
  });
  return { version: entry.version, changed };
}, 'GET');

const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_MIN_FORCE_MS = 10_000;
let quotaCache = { ts: 0, mtimeMs: 0, data: null };
let quotaInFlight = null;

function loadGlobalQuotaCache() {
  if (!existsSync(QUOTA_CACHE_PATH)) return quotaCache.data;
  try {
    const st = statSync(QUOTA_CACHE_PATH);
    if (quotaCache.data && st.mtimeMs === quotaCache.mtimeMs) {
      return quotaCache.data;
    }
    const parsed = JSON.parse(readFileSync(QUOTA_CACHE_PATH, 'utf-8'));
    if (parsed && typeof parsed === 'object' && parsed.available) {
      const ts = Number(parsed.fetchedAt) || st.mtimeMs || Date.now();
      quotaCache = { ts, mtimeMs: st.mtimeMs, data: parsed };
      return parsed;
    }
  } catch {
    // 忽略损坏的全局限额缓存文件
  }
  return quotaCache.data;
}

function saveGlobalQuotaCache(data) {
  try {
    writeJsonAtomic(QUOTA_CACHE_PATH, data);
    const st = statSync(QUOTA_CACHE_PATH);
    quotaCache = { ts: data.fetchedAt || Date.now(), mtimeMs: st.mtimeMs, data };
  } catch {
    quotaCache = { ts: data.fetchedAt || Date.now(), mtimeMs: quotaCache.mtimeMs, data };
  }
}

function parseGeminiQuotaBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const fracRaw = Number(bucket.remainingFraction);
  const remainingFraction = Number.isFinite(fracRaw) ? Math.max(0, Math.min(1, fracRaw)) : null;
  if (remainingFraction === null) return null;
  return {
    remainingFraction,
    remainingPct: Number((remainingFraction * 100).toFixed(1)),
    resetTime: typeof bucket.resetTime === 'string' ? bucket.resetTime : null,
  };
}

async function getGeminiPlanQuota({ force = false } = {}) {
  const now = Date.now();
  const ttl = force ? QUOTA_MIN_FORCE_MS : QUOTA_CACHE_TTL_MS;
  const cached = loadGlobalQuotaCache();
  if (cached && now - (Number(cached.fetchedAt) || quotaCache.ts) < ttl) {
    return cached;
  }
  if (quotaInFlight) return quotaInFlight;

  quotaInFlight = (async () => {
    try {
      const resp = await withLsRpcGuard(() =>
        lsRequest('RetrieveUserQuotaSummary', {
          metadata: { ideName: 'antigravity', extensionName: 'antigravity' },
        }),
      );
      const groups = Array.isArray(resp?.response?.groups) ? resp.response.groups : [];
      const geminiGroup =
        groups.find((g) => Array.isArray(g?.buckets) && g.buckets.some((b) => String(b?.bucketId || '').startsWith('gemini-'))) ||
        groups.find((g) => /gemini/i.test(String(g?.displayName || '')) && !/claude|gpt|3p/i.test(String(g?.displayName || '')));

      const buckets = Array.isArray(geminiGroup?.buckets) ? geminiGroup.buckets : [];
      const b5h = buckets.find((b) => b?.bucketId === 'gemini-5h' || b?.window === '5h');
      const bWeekly = buckets.find((b) => b?.bucketId === 'gemini-weekly' || b?.window === 'weekly');

      const data = {
        available: Boolean(b5h || bWeekly),
        fiveHour: parseGeminiQuotaBucket(b5h),
        weekly: parseGeminiQuotaBucket(bWeekly),
        fetchedAt: Date.now(),
      };
      if (data.available) {
        saveGlobalQuotaCache(data);
        return data;
      }
      return cached || { available: false, fiveHour: null, weekly: null, fetchedAt: Date.now() };
    } catch {
      return cached || { available: false, fiveHour: null, weekly: null, fetchedAt: Date.now() };
    } finally {
      quotaInFlight = null;
    }
  })();

  return quotaInFlight;
}

app.api('/api/quota', async (data) => {
  const force = data?.force === '1' || data?.force === true;
  return await getGeminiPlanQuota({ force });
}, 'GET');

app.run();
refreshCatalog();
