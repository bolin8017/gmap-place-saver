import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';

export async function appendBenchmark(record, { config = loadConfig() } = {}) {
  try {
    await fs.mkdir(path.dirname(config.benchmarkLog), { recursive: true });
    await fs.appendFile(config.benchmarkLog, `${JSON.stringify(record)}\n`);
  } catch (error) {
    console.error(`benchmark log write failed: ${error.message}`);
  }
}

// One row shape for the CLI and the MCP server, so the summary covers both.
export function resolveRecord(result) {
  return {
    kind: 'gmap_resolve_wrapper', mode: result.mode,
    confidence: result.confirmation?.confidence || result.social?.confidence,
    targetList: result.confirmation?.targetList || '', fastPath: result.fastPath,
    needsBrowserSnapshot: result.needsBrowserSnapshot, elapsedMs: result.elapsedMs,
    steps: result.steps, at: new Date().toISOString(),
  };
}

export function saveRecord(result) {
  return {
    kind: 'save_place', dryRun: Boolean(result.dryRun), placeQuery: result.placeQuery,
    placeUrl: result.placeUrl, listName: result.listName, placeFoundLikely: result.placeFoundLikely,
    saveClicked: result.saveClicked, listClicked: result.listClicked, savedIndicator: result.savedIndicator,
    listNameVisible: result.listNameVisible, successLikely: result.successLikely,
    elapsedMs: result.elapsedMs, at: new Date().toISOString(),
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function benchmarkSummary(limit = 100, { config = loadConfig() } = {}) {
  // Missing log (fresh install) means zero rows, not a crash; a corrupt line
  // (interrupted append) drops that line, not the whole summary.
  let text = '';
  try { text = await fs.readFile(config.benchmarkLog, 'utf8'); } catch { /* no log yet */ }
  const rows = text.trim().split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const recent = rows.slice(-limit);
  const byKind = {};
  for (const row of recent) {
    (byKind[row.kind] ??= []).push(row.elapsedMs || 0);
  }
  const summary = Object.fromEntries(Object.entries(byKind).map(([kind, values]) => [kind, {
    count: values.length,
    avgMs: Math.round(values.reduce((a, b) => a + b, 0) / values.length),
    p50Ms: percentile(values, 50),
    p90Ms: percentile(values, 90),
    maxMs: Math.max(...values),
  }]));
  return { benchmarkLog: config.benchmarkLog, totalRows: rows.length, summarizedRows: recent.length, summary, recent };
}
