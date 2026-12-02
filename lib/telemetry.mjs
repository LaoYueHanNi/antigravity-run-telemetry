/**
 * 共享遥测解析模块：供 Hook 与 Sidecar 共同使用。
 */
import { existsSync, readFileSync } from 'node:fs';

// Gemini 系列模型官方公开定价（单位：USD / 1M tokens）
const GEMINI_PRICING = [
  {
    prefix: 'gemini-4-neon',
    tiers: [{ maxContext: Infinity, input: 3.0, output: 15.0, cacheRead: 0.15 }],
  },
  {
    prefix: 'gemini-4-hydrogen',
    tiers: [{ maxContext: Infinity, input: 1.5, output: 7.5, cacheRead: 0.075 }],
  },
  {
    prefix: 'gemini-4-argon',
    tiers: [{ maxContext: Infinity, input: 2.0, output: 10.0, cacheRead: 0.1 }],
  },
  {
    prefix: 'gemini-4-carbon',
    tiers: [{ maxContext: Infinity, input: 2.0, output: 10.0, cacheRead: 0.1 }],
  },
  {
    prefix: 'gemini-3.8-flash',
    tiers: [{ maxContext: Infinity, input: 0.75, output: 3.75, cacheRead: 0.075 }],
  },
  {
    prefix: 'gemini-3.6-flash',
    tiers: [{ maxContext: Infinity, input: 0.75, output: 3.75, cacheRead: 0.075 }],
  },
  {
    prefix: 'gemini-3.1-pro',
    tiers: [
      { maxContext: 200_000, input: 2.0, output: 12.0, cacheRead: 0.2 },
      { maxContext: Infinity, input: 4.0, output: 18.0, cacheRead: 0.4 },
    ],
  },
  {
    prefix: 'gemini-3-pro',
    tiers: [
      { maxContext: 200_000, input: 2.0, output: 12.0, cacheRead: 0.2 },
      { maxContext: Infinity, input: 4.0, output: 18.0, cacheRead: 0.4 },
    ],
  },
  {
    prefix: 'gemini-2.5-pro',
    tiers: [
      { maxContext: 200_000, input: 1.25, output: 10.0, cacheRead: 0.125 },
      { maxContext: Infinity, input: 2.5, output: 15.0, cacheRead: 0.25 },
    ],
  },
  {
    prefix: 'gemini-2.5-flash-lite',
    tiers: [{ maxContext: Infinity, input: 0.1, output: 0.4, cacheRead: 0.01 }],
  },
  {
    prefix: 'gemini-2.5-flash',
    tiers: [{ maxContext: Infinity, input: 0.3, output: 2.5, cacheRead: 0.03 }],
  },
];

const MODEL_DISPLAY_NAMES = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-control': 'Gemini 3.8 Flash Control',
  'gemini-3.8-flash-tiered': 'Gemini 3.8 Flash Tiered',
  'gemini-3.6-flash': 'Gemini 3.6 Flash',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite',
  'gemini-3.1-pro': 'Gemini 3.1 Pro',
  'gemini-3.1-pro-preview': 'Gemini 3.1 Pro Preview',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash-Lite',
  'gemini-4-argon-trial': 'Gemini 4 Argon Trial',
  'gemini-4-hydrogen-tiered': 'Gemini 4 Hydrogen Tiered',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 Thinking',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'gpt-oss-120b': 'GPT-OSS 120B',
};

// 内置 Antigravity 模型占位符 → 真实模型 ID 种子字典（参考 cc-switch-analyzer）
export const DEFAULT_ANTIGRAVITY_MODEL_MAP = {
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: 'gpt-oss-120b-medium',
  MODEL_PLACEHOLDER_M198: 'gemini-3.5-flash-lite',
  MODEL_PLACEHOLDER_M26: 'claude-opus-4-6-thinking',
  MODEL_PLACEHOLDER_M318: 'gemini-3.8-flash',
  MODEL_PLACEHOLDER_M320: 'gemini-3.8-flash-control',
  MODEL_PLACEHOLDER_M322: 'gemini-3.8-flash-tiered',
  MODEL_PLACEHOLDER_M35: 'claude-sonnet-4-6',
  MODEL_PLACEHOLDER_M400: 'claude-opus-5-5-low',
  MODEL_PLACEHOLDER_M401: 'claude-opus-5-5-medium',
  MODEL_PLACEHOLDER_M403: 'claude-sonnet-5-5-low',
  MODEL_PLACEHOLDER_M418: 'gemini-4-argon-trial',
  MODEL_PLACEHOLDER_M419: 'gemini-4-argon-trial',
  MODEL_PLACEHOLDER_M438: 'gemini-4-carbon',
  MODEL_PLACEHOLDER_M525: 'gemini-4-hydrogen',
  MODEL_PLACEHOLDER_M526: 'gemini-4-hydrogen',
  MODEL_PLACEHOLDER_M528: 'gemini-4-hydrogen',
  MODEL_PLACEHOLDER_M530: 'gemini-4-hydrogen-tiered-high',
  MODEL_PLACEHOLDER_M531: 'gemini-4-hydrogen-tiered-xhigh',
  MODEL_PLACEHOLDER_M532: 'gemini-4-neon',
  MODEL_PLACEHOLDER_M533: 'gemini-4-neon',
};

/**
 * 从 GetCascadeTrajectoryGeneratorMetadata 提取「占位符 → 真实模型 ID」映射。
 */
export function parseGeneratorModelMap(metadataPayload) {
  const map = {};
  const entries = metadataPayload?.generatorMetadata;
  if (!Array.isArray(entries)) return map;
  for (const entry of entries) {
    const chatModel = entry?.chatModel;
    if (!chatModel || typeof chatModel !== 'object') continue;
    const placeholder = typeof chatModel.model === 'string' ? chatModel.model.trim() : '';
    const responseModel = typeof chatModel.responseModel === 'string' ? chatModel.responseModel.trim() : '';
    if (
      !placeholder ||
      !responseModel ||
      placeholder === responseModel ||
      responseModel.startsWith('MODEL_PLACEHOLDER_')
    ) {
      continue;
    }
    map[placeholder] = responseModel;
  }
  return map;
}

/**
 * 将原始模型名或占位符解析为真实模型 ID：
 * 当前会话 chatModel 映射 > 本地持久化字典 > 内置种子字典 > 保留原占位符/原始名。
 */
export function resolveAntigravityModel(rawModel, sessionMap = {}, persistedMap = {}) {
  const key = String(rawModel || '').trim();
  if (!key) return 'unknown';
  return (
    sessionMap[key] ||
    persistedMap[key] ||
    DEFAULT_ANTIGRAVITY_MODEL_MAP[key] ||
    key
  );
}

function durationBetweenIsoMs(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return null;
  return Math.round(e - s);
}

/**
 * 从 GetCascadeTrajectory 的 steps[] 提取上下文压缩（CORTEX_STEP_TYPE_CHECKPOINT）用量。
 * 优先读取 metadata.retryInfos[].usage，为空时回退 metadata.modelUsage；
 * 完全没有模型占位符的旧版记录直接丢弃。
 */
export function parseCheckpointSteps(trajectoryPayload, sessionMap = {}, persistedMap = {}) {
  const steps = trajectoryPayload?.trajectory?.steps;
  if (!Array.isArray(steps)) return [];

  const seen = new Set();
  const out = [];

  for (const step of steps) {
    if (step?.type !== 'CORTEX_STEP_TYPE_CHECKPOINT') continue;
    const metadata = step?.metadata;
    if (!metadata || typeof metadata !== 'object') continue;

    const createdAt = typeof metadata.createdAt === 'string' ? metadata.createdAt : null;
    const latencyMs = durationBetweenIsoMs(metadata.startedAt, metadata.completedAt);
    const stepIndexRaw = metadata.sourceTrajectoryStepInfo?.stepIndex;
    const stepIndex = typeof stepIndexRaw === 'number' ? stepIndexRaw : null;
    const fallbackModel = typeof metadata.modelUsage?.model === 'string' ? metadata.modelUsage.model.trim() : '';

    const usages = [];
    if (Array.isArray(metadata.retryInfos)) {
      for (const retry of metadata.retryInfos) {
        if (retry?.usage && typeof retry.usage === 'object') {
          usages.push(retry.usage);
        }
      }
    }
    if (usages.length === 0 && metadata.modelUsage && typeof metadata.modelUsage === 'object') {
      usages.push(metadata.modelUsage);
    }

    for (let idx = 0; idx < usages.length; idx++) {
      const usage = usages[idx];
      const uModel = typeof usage.model === 'string' ? usage.model.trim() : '';
      const rawModel = uModel || fallbackModel;
      // 完全没有模型占位符的旧版记录直接丢弃
      if (!rawModel) continue;

      const dedupKey = usage.responseId || usage.messageId || `cp:${stepIndex ?? createdAt ?? out.length}:${idx}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const resolvedModel = resolveAntigravityModel(rawModel, sessionMap, persistedMap);
      const { baseModel, displayName, thinkingLevel } = splitModelAndThinking(resolvedModel);
      const inputTokens = Number(usage.inputTokens) || 0;
      const outputTokens = Number(usage.outputTokens) || 0;
      const cacheReadTokens = Number(usage.cacheReadTokens) || 0;
      const tps = latencyMs !== null && latencyMs > 0
        ? Number(((outputTokens / latencyMs) * 1000).toFixed(1))
        : null;

      out.push({
        stepIndex,
        model: resolvedModel,
        rawModel,
        baseModel,
        displayName,
        thinkingLevel,
        startedAt: typeof metadata.startedAt === 'string' ? metadata.startedAt : createdAt,
        createdAt,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        latencyMs,
        tps,
        isCheckpoint: true,
      });
    }
  }

  return out;
}

export function formatModelDisplayName(baseModel) {
  const key = String(baseModel || '').toLowerCase();
  if (MODEL_DISPLAY_NAMES[key]) return MODEL_DISPLAY_NAMES[key];
  return String(baseModel || 'Unknown')
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

export function splitModelAndThinking(modelStr) {
  const raw = String(modelStr || 'unknown').trim() || 'unknown';
  const m = raw.match(/^(.*?)-(minimal|low|medium|high|xhigh|max|none|off)$/i);
  const baseModel = m ? m[1] : raw;
  const thinkingLevel = m ? m[2].toLowerCase() : null;
  return { baseModel, displayName: formatModelDisplayName(baseModel), thinkingLevel };
}

export function estimateStepCostBreakdown(step) {
  const model = String(step.model || '').toLowerCase();
  const entry = GEMINI_PRICING.find((p) => model.startsWith(p.prefix));
  if (!entry) return null;
  const contextTokens = (step.inputTokens || 0) + (step.cacheReadTokens || 0);
  const tier = entry.tiers.find((t) => contextTokens <= t.maxContext) || entry.tiers[entry.tiers.length - 1];
  const inputUsd = ((step.inputTokens || 0) * tier.input) / 1_000_000;
  const outputUsd = ((step.outputTokens || 0) * tier.output) / 1_000_000;
  const cacheReadUsd = ((step.cacheReadTokens || 0) * tier.cacheRead) / 1_000_000;
  const savedUsd = ((step.cacheReadTokens || 0) * Math.max(0, tier.input - tier.cacheRead)) / 1_000_000;
  const tierLabel = entry.tiers.length > 1
    ? (tier.maxContext === Infinity ? '>200K' : '≤200K')
    : null;
  return {
    totalUsd: inputUsd + outputUsd + cacheReadUsd,
    inputUsd,
    outputUsd,
    cacheReadUsd,
    savedUsd,
    tierLabel,
  };
}

export function estimateStepCostUsd(step) {
  const detail = estimateStepCostBreakdown(step);
  return detail ? detail.totalUsd : null;
}

function unquoteArg(val) {
  if (val === null || val === undefined) return '';
  let s = String(val).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed.trim();
    } catch {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function formatToolTarget(name, args) {
  if (!args || typeof args !== 'object') return '';
  const pathRaw = unquoteArg(args.Path || args.TargetFile || args.path || '');
  if (pathRaw) {
    const file = pathRaw.split(/[/\\]/).pop() || pathRaw;
    const sLine = unquoteArg(args.StartLine);
    const eLine = unquoteArg(args.EndLine);
    return sLine ? `${file}:${sLine}${eLine ? '-' + eLine : ''}` : file;
  }
  const summary = unquoteArg(args.toolSummary || args.Description || args.Role || args.TypeName || '');
  if (summary) return summary.length > 40 ? `${summary.slice(0, 40)}…` : summary;
  const cmd = unquoteArg(args.CommandLine || args.query || args.pattern || '');
  if (cmd) return cmd.length > 42 ? `${cmd.slice(0, 42)}…` : cmd;
  if (Array.isArray(args.edits)) return `${args.edits.length} files`;
  if (Array.isArray(args.queries)) return `${args.queries.length} queries`;
  return '';
}

function extractStepActions(row) {
  const list = Array.isArray(row?.tool_calls) ? row.tool_calls : [];
  const actions = [];
  for (const tc of list.slice(0, 12)) {
    const rawName = String(tc?.name || '').trim();
    if (!rawName) continue;
    const shortName = rawName.replace(/^mcp_[^_]+_[^_]+_/, '').replace(/^call_mcp_tool$/, tc?.args?.ToolName ? unquoteArg(tc.args.ToolName) : rawName);
    const target = formatToolTarget(rawName, tc?.args);
    actions.push({ name: shortName, target });
  }
  return actions;
}

export function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const items = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch {
        // 忽略半截写入行
      }
    }
    return items;
  } catch {
    return [];
  }
}

export function buildInvocationSpans(timingEvents) {
  const spans = [];
  let pendingPre = null;

  for (const ev of timingEvents) {
    if (ev.event === 'PreInvocation') {
      pendingPre = ev;
      continue;
    }
    if (pendingPre && (ev.event === 'PreToolUse' || ev.event === 'PostInvocation' || ev.event === 'Stop')) {
      const durationMs = Math.max(0, (ev.ts || 0) - (pendingPre.ts || 0));
      spans.push({
        startTs: pendingPre.ts,
        endTs: ev.ts,
        durationMs,
        initialNumSteps: pendingPre.initialNumSteps,
        invocationNum: pendingPre.invocationNum,
      });
      pendingPre = null;
    }
  }

  const isRunning = pendingPre !== null;
  const activeStartTs = pendingPre?.ts || null;
  return { spans, isRunning, activeStartTs };
}

function extractPromptFirstLine(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const reqMatch = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (reqMatch ? reqMatch[1] : rawContent)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .trim();
  if (!body) return '';
  const firstLine = body.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return firstLine.length > 64 ? `${firstLine.slice(0, 64)}…` : firstLine;
}

function findTargetRunForCheckpoint(runs, cp) {
  if (runs.length === 0) return null;
  if (typeof cp.stepIndex === 'number') {
    for (let i = runs.length - 1; i >= 0; i--) {
      const uIdx = runs[i].userStepIndex;
      if (typeof uIdx === 'number' && uIdx <= cp.stepIndex) {
        return runs[i];
      }
    }
    return runs[0];
  }
  const cpMs = cp.createdAt ? Date.parse(cp.createdAt) : NaN;
  if (!Number.isNaN(cpMs)) {
    for (let i = runs.length - 1; i >= 0; i--) {
      const rMs = runs[i].startedAt ? Date.parse(runs[i].startedAt) : NaN;
      if (!Number.isNaN(rMs) && rMs <= cpMs) {
        return runs[i];
      }
    }
  }
  return runs[runs.length - 1];
}

export function parseRuns(transcriptRows, timingEvents, checkpointSteps = []) {
  const { spans, isRunning, activeStartTs } = buildInvocationSpans(timingEvents);

  const runs = [];
  let current = null;

  for (const row of transcriptRows) {
    if (row.type === 'USER_INPUT' || row.source === 'USER_EXPLICIT' || row.source === 'USER') {
      if (current) runs.push(current);
      current = {
        runIndex: runs.length + 1,
        promptPreview: extractPromptFirstLine(row.content),
        startedAt: row.created_at || null,
        userStepIndex: row.step_index ?? null,
        steps: [],
      };
    } else if (row.source === 'MODEL' && (row.input_tokens !== undefined || row.output_tokens !== undefined)) {
      if (!current) {
        current = {
          runIndex: 1,
          promptPreview: 'Initial run',
          startedAt: row.created_at || null,
          userStepIndex: 0,
          steps: [],
        };
      }
      const modelRaw = row.model || 'unknown';
      const { baseModel, displayName, thinkingLevel } = splitModelAndThinking(modelRaw);
      current.steps.push({
        stepIndex: row.step_index ?? null,
        model: modelRaw,
        baseModel,
        displayName,
        thinkingLevel,
        createdAt: row.created_at || null,
        inputTokens: Number(row.input_tokens) || 0,
        cacheReadTokens: Number(row.cache_read_tokens) || 0,
        outputTokens: Number(row.output_tokens) || 0,
        actions: extractStepActions(row),
        thinkingChars: typeof row.thinking === 'string' ? row.thinking.length : 0,
        replyChars: typeof row.content === 'string' ? row.content.length : 0,
      });
    }
  }
  if (current) runs.push(current);

  if (Array.isArray(checkpointSteps) && checkpointSteps.length > 0) {
    for (const cp of checkpointSteps) {
      let targetRun = findTargetRunForCheckpoint(runs, cp);
      if (!targetRun) {
        targetRun = {
          runIndex: 1,
          promptPreview: 'Initial run',
          startedAt: cp.createdAt || null,
          userStepIndex: 0,
          steps: [],
        };
        runs.push(targetRun);
      }
      targetRun.steps.push({ ...cp, isCheckpoint: true });
    }
    for (const run of runs) {
      run.steps.sort((a, b) => {
        const ai = typeof a.stepIndex === 'number' ? a.stepIndex : Number.MAX_SAFE_INTEGER;
        const bi = typeof b.stepIndex === 'number' ? b.stepIndex : Number.MAX_SAFE_INTEGER;
        if (ai !== bi) return ai - bi;
        const at = a.createdAt ? Date.parse(a.createdAt) : 0;
        const bt = b.createdAt ? Date.parse(b.createdAt) : 0;
        return at - bt;
      });
    }
  }

  const usedSpans = new Set();

  // 在未使用 span 中选择与当前步骤最匹配的项：优先 stepIndex 差值最小，其次时间戳最接近
  const findBestSpanIdx = (step) => {
    if (typeof step.stepIndex !== 'number') return -1;
    const rawCreated = step.createdAt;
    const createdMs = typeof rawCreated === 'number' && Number.isFinite(rawCreated)
      ? rawCreated
      : (typeof rawCreated === 'string' && rawCreated ? Date.parse(rawCreated) : NaN);
    const hasCreated = Number.isFinite(createdMs);

    let bestIdx = -1;
    let bestDiff = Infinity;
    let bestTimeDist = Infinity;

    for (let i = 0; i < spans.length; i++) {
      if (usedSpans.has(i)) continue;
      const sp = spans[i];
      if (typeof sp.initialNumSteps !== 'number' || sp.initialNumSteps > step.stepIndex) continue;

      let timeDist = Infinity;
      if (hasCreated && typeof sp.startTs === 'number') {
        const dStart = Math.abs(sp.startTs - createdMs);
        const dEnd = typeof sp.endTs === 'number' ? Math.abs(sp.endTs - createdMs) : Infinity;
        timeDist = Math.min(dStart, dEnd);
        if (timeDist > 60_000) continue;
      }

      const diff = step.stepIndex - sp.initialNumSteps;
      if (diff < bestDiff || (diff === bestDiff && timeDist < bestTimeDist)) {
        bestIdx = i;
        bestDiff = diff;
        bestTimeDist = timeDist;
        if (diff === 0 && (!hasCreated || timeDist <= 5_000)) break;
      }
    }
    return bestIdx;
  };

  // 先消耗压缩（checkpoint）步骤自身对应的 Hook span，避免被后续普通步骤误抢
  for (const run of runs) {
    for (const step of run.steps) {
      if (!step.isCheckpoint) continue;
      const cpSpanIdx = findBestSpanIdx(step);
      if (cpSpanIdx !== -1 && step.stepIndex - spans[cpSpanIdx].initialNumSteps <= 2) {
        usedSpans.add(cpSpanIdx);
      }
    }
  }

  for (const run of runs) {
    for (const step of run.steps) {
      if (step.isCheckpoint) continue;
      const matchedIdx = findBestSpanIdx(step);
      const matched = matchedIdx !== -1 ? spans[matchedIdx] : null;

      if (matchedIdx !== -1 && matched) {
        usedSpans.add(matchedIdx);
        step.startedAt = matched.startTs || step.createdAt || null;
        step.latencyMs = matched.durationMs;
        step.tps = matched.durationMs > 0
          ? Number(((step.outputTokens / matched.durationMs) * 1000).toFixed(1))
          : null;
      } else {
        step.startedAt = step.createdAt || null;
        step.latencyMs = null;
        step.tps = null;
      }
    }
  }

  const summarized = runs.map((run, idx) => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let timedMs = 0;
    let timedOutputTokens = 0;
    let timedSteps = 0;
    let costUsd = 0;
    let hasPricedStep = false;

    for (const s of run.steps) {
      inputTokens += s.inputTokens;
      outputTokens += s.outputTokens;
      cacheReadTokens += s.cacheReadTokens;
      const costDetail = estimateStepCostBreakdown(s);
      if (costDetail) {
        s.costUsd = costDetail.totalUsd;
        s.costDetail = costDetail;
        costUsd += costDetail.totalUsd;
        hasPricedStep = true;
      } else {
        s.costUsd = null;
        s.costDetail = null;
      }
      if (s.latencyMs !== null && s.latencyMs > 0) {
        timedMs += s.latencyMs;
        timedOutputTokens += s.outputTokens;
        timedSteps += 1;
      }
    }

    const totalTokens = inputTokens + outputTokens + cacheReadTokens;
    const cacheDenominator = inputTokens + cacheReadTokens;
    const cacheHitRate = cacheDenominator > 0
      ? Number(((cacheReadTokens / cacheDenominator) * 100).toFixed(1))
      : 0;
    const avgLatencyMs = timedSteps > 0 ? Math.round(timedMs / timedSteps) : null;
    const effectiveTps = timedMs > 0
      ? Number(((timedOutputTokens / timedMs) * 1000).toFixed(1))
      : null;

    const isLatest = idx === runs.length - 1;
    return {
      ...run,
      stepCount: run.steps.length,
      timedSteps,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
      costUsd: hasPricedStep ? costUsd : null,
      cacheHitRate,
      avgLatencyMs,
      effectiveTps,
      isRunning: isLatest && isRunning,
      activeElapsedMs: isLatest && isRunning && activeStartTs ? Math.max(0, Date.now() - activeStartTs) : null,
    };
  });

  return {
    runs: summarized,
    hasTimingData: spans.length > 0 || isRunning,
    isRunning,
  };
}

export function fmtK(n) {
  if (n === null || n === undefined) return '—';
  const num = Number(n);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(num);
}

export function fmtLatency(ms) {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function toLocalDateKey(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toLocalDateAndSlot2h(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return {
    dateKey: `${y}-${m}-${day}`,
    slot2h: Math.floor(d.getHours() / 2),
  };
}

function createEmptyMetricAcc() {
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

function accumulateStepToBucket(acc, s) {
  acc.stepCount += 1;
  acc.inputTokens += s.inputTokens || 0;
  acc.outputTokens += s.outputTokens || 0;
  acc.cacheReadTokens += s.cacheReadTokens || 0;
  if (s.costUsd !== null && s.costUsd !== undefined) {
    acc.costUsd += s.costUsd;
    acc.hasPricedStep = true;
  }
  if (s.latencyMs !== null && s.latencyMs > 0) {
    acc.timedSteps += 1;
    acc.timedMs += s.latencyMs;
    acc.timedOutputTokens += s.outputTokens || 0;
  }
}

/**
 * 将单个会话的 runs 按本地日期分桶，同时按模型与 2 小时时段聚合，供每日/多日汇总视图缓存复用。
 * 返回格式：{ [dateKey]: { models: { [model]: ... }, slots2h: { [0..11]: ... } } }
 */
export function buildSessionDailyBuckets(transcriptRows, timingEvents, checkpointSteps = []) {
  const { runs } = parseRuns(transcriptRows, timingEvents, checkpointSteps);
  const buckets = Object.create(null);

  for (const run of runs) {
    for (const s of run.steps) {
      const info = toLocalDateAndSlot2h(s.createdAt) || toLocalDateAndSlot2h(run.startedAt);
      if (!info) continue;
      const { dateKey, slot2h } = info;
      if (!buckets[dateKey]) {
        buckets[dateKey] = {
          models: Object.create(null),
          slots2h: Object.create(null),
        };
      }
      const dayBucket = buckets[dateKey];
      const model = s.baseModel || s.model || 'unknown';
      if (!dayBucket.models[model]) {
        dayBucket.models[model] = {
          ...createEmptyMetricAcc(),
          thinkingLevels: [],
        };
      }
      const m = dayBucket.models[model];
      if (s.thinkingLevel && !m.thinkingLevels.includes(s.thinkingLevel)) {
        m.thinkingLevels.push(s.thinkingLevel);
      }
      accumulateStepToBucket(m, s);

      if (!dayBucket.slots2h[slot2h]) {
        dayBucket.slots2h[slot2h] = createEmptyMetricAcc();
      }
      accumulateStepToBucket(dayBucket.slots2h[slot2h], s);
    }
  }

  return buckets;
}
