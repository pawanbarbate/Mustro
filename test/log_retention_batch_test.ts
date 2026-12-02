import assert from 'node:assert/strict';
import {
  appendLogsWithCap,
  createInitialDashboardState,
  dashboardReducer,
  DEFAULT_MAX_LOG_LINES,
  DEFAULT_MAX_ERROR_LINES
} from '../src/state/dashboardReducer.js';
import { MustroConfig } from '../src/types/config.js';
import { LogEntry } from '../src/types/index.js';

function makeLog(id: number, service: string, level: 'info' | 'error' = 'info'): LogEntry {
  return {
    id: `${service}-${id}`,
    timestamp: '12:00:00',
    service,
    message: `line-${id}`,
    level
  };
}

function runLogRetentionBatchTests() {
  // 1. appendLogsWithCap edge cases
  assert.deepEqual(appendLogsWithCap([1, 2], [], 5), [1, 2]);
  assert.deepEqual(appendLogsWithCap([1, 2], [3, 4], 5), [1, 2, 3, 4]);
  assert.deepEqual(appendLogsWithCap([1, 2, 3], [4, 5, 6], 4), [3, 4, 5, 6]);
  assert.deepEqual(appendLogsWithCap([1, 2], [10, 11, 12, 13, 14], 3), [12, 13, 14]);

  // 2. Default and configurable retention limits
  const baseConfig: MustroConfig = {
    name: 'retention-test',
    services: Array.from({ length: 8 }, (_, i) => ({
      name: `svc-${i}`,
      path: '.',
      command: 'echo ok'
    }))
  };

  const defaultState = createInitialDashboardState(baseConfig);
  assert.equal(defaultState.maxLogLines, DEFAULT_MAX_LOG_LINES);
  assert.equal(defaultState.maxErrorLines, DEFAULT_MAX_ERROR_LINES);

  const customState = createInitialDashboardState({
    ...baseConfig,
    settings: { maxLogLines: 5000 }
  });
  assert.equal(customState.maxLogLines, 5000);
  assert.equal(customState.maxErrorLines, 2000);

  const minClampedState = createInitialDashboardState({
    ...baseConfig,
    settings: { maxLogLines: 10 }
  });
  assert.equal(minClampedState.maxLogLines, 100);
  assert.equal(minClampedState.maxErrorLines, 100);

  // 3. Batching 8 services x 10,000 lines (80,000 total) preserves 10k per service
  let state = defaultState;
  const start = performance.now();
  const batchSize = 500;
  const entries: { serviceName: string; log: LogEntry }[] = [];

  for (let i = 0; i < 10000; i++) {
    for (let s = 0; s < 8; s++) {
      const svcName = `svc-${s}`;
      const isErr = i % 4 === 0; // 2,500 errors per service
      entries.push({
        serviceName: svcName,
        log: makeLog(i, svcName, isErr ? 'error' : 'info')
      });
      if (entries.length >= batchSize) {
        state = dashboardReducer(state, {
          type: 'APPEND_REAL_LOGS_BATCH',
          entries: entries.splice(0, entries.length)
        });
      }
    }
  }
  if (entries.length > 0) {
    state = dashboardReducer(state, { type: 'APPEND_REAL_LOGS_BATCH', entries });
  }
  const elapsedMs = performance.now() - start;

  assert.equal(state.globalLogs.length, 10000, 'globalLogs should retain 10,000 entries');
  for (const svc of state.services) {
    assert.equal(svc.logs?.length, 10000, `${svc.name} should retain all 10,000 log lines`);
    assert.equal(svc.logs?.[0]?.message, 'line-0', `${svc.name} should keep from line-0`);
    assert.equal(svc.logs?.[9999]?.message, 'line-9999', `${svc.name} should end at line-9999`);
    assert.equal(svc.errorLogs?.length, 2000, `${svc.name} errorLogs should cap at 2,000`);
    assert.equal(svc.errors, 2500, `${svc.name} total error count should be 2,500`);
    assert.equal(svc.lastError, 'line-9996');
  }
  assert.equal(state.metrics.errorsTotal, 2500 * 8);

  // 4. Single APPEND_REAL_LOG remains compatible and rolls the window
  state = dashboardReducer(state, {
    type: 'APPEND_REAL_LOG',
    serviceName: 'svc-0',
    log: makeLog(10000, 'svc-0', 'info')
  });
  assert.equal(state.services[0]?.logs?.length, 10000);
  assert.equal(state.services[0]?.logs?.[0]?.message, 'line-1');
  assert.equal(state.services[0]?.logs?.[9999]?.message, 'line-10000');

  console.log(`✅ Log retention & batching test passed (80k lines in ${Math.round(elapsedMs)}ms)`);
}

runLogRetentionBatchTests();
