import React, { useEffect, useRef, useCallback } from 'react';
import { DashboardAction, DashboardState, DEFAULT_MAX_LOG_LINES } from '../state/dashboardReducer.js';
import { MustroConfig } from '../types/config.js';
import { ProcessCallbacks, LogEntry } from '../types/index.js';
import { processManager } from '../services/processManager.js';

const LOG_BATCH_INTERVAL_MS = 32;
const LOG_BATCH_IMMEDIATE_THRESHOLD = 500;

export interface UseProcessRunnerProps {
  config?: MustroConfig;
  state: DashboardState;
  dispatch: React.Dispatch<DashboardAction>;
}

export function useProcessRunner({ config, state, dispatch }: UseProcessRunnerProps) {
  const isLiveRef = useRef(state.isLive);
  isLiveRef.current = state.isLive;

  const servicesRef = useRef(state.services);
  servicesRef.current = state.services;

  const maxPausedBuffer = Math.max(500, config?.settings?.maxLogLines ?? DEFAULT_MAX_LOG_LINES);
  const maxPausedBufferRef = useRef(maxPausedBuffer);
  maxPausedBufferRef.current = maxPausedBuffer;

  const pausedBufferRef = useRef<{ serviceName: string; log: LogEntry }[]>([]);
  const pendingLiveBatchRef = useRef<{ serviceName: string; log: LogEntry }[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushPendingLiveBatch = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (pendingLiveBatchRef.current.length === 0) return;
    const entries = pendingLiveBatchRef.current.splice(0, pendingLiveBatchRef.current.length);
    dispatch({ type: 'APPEND_REAL_LOGS_BATCH', entries });
  }, [dispatch]);

  // Flush buffered logs when live mode resumes
  useEffect(() => {
    if (state.isLive && pausedBufferRef.current.length > 0) {
      const buffered = pausedBufferRef.current.splice(0, pausedBufferRef.current.length);
      dispatch({ type: 'APPEND_REAL_LOGS_BATCH', entries: buffered });
    }
  }, [state.isLive, dispatch]);

  // Clear pending flush timer on unmount
  useEffect(() => {
    return () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, []);

  const callbacksRef = useRef<ProcessCallbacks>({
    onLog: (serviceName: string, log: LogEntry) => {
      if (isLiveRef.current) {
        pendingLiveBatchRef.current.push({ serviceName, log });
        if (pendingLiveBatchRef.current.length >= LOG_BATCH_IMMEDIATE_THRESHOLD) {
          flushPendingLiveBatch();
        } else if (!flushTimerRef.current) {
          flushTimerRef.current = setTimeout(flushPendingLiveBatch, LOG_BATCH_INTERVAL_MS);
        }
      } else {
        pausedBufferRef.current.push({ serviceName, log });
        const cap = maxPausedBufferRef.current;
        if (pausedBufferRef.current.length > cap + 250) {
          pausedBufferRef.current.splice(0, pausedBufferRef.current.length - cap);
        }
      }
    },
    onStatusChange: (serviceName: string, status, pid, error, statusText) => {
      flushPendingLiveBatch();
      dispatch({ type: 'PROCESS_STATUS_CHANGED', serviceName, status, pid, error, statusText });
    }
  });

  // 1. Start all auto-start configured services on mount with pacing & concurrency settings
  useEffect(() => {
    if (!config || !config.services || config.services.length === 0) {
      return;
    }

    processManager.startAll(config.services, callbacksRef.current, config.settings);

    return () => {
      processManager.stopAll().catch(() => {});
    };
  }, [config]);

  // 3. Restart service handler
  const handleRestart = useCallback(async (index: number) => {
    if (!config?.services || config.services.length === 0) return;
    const service = servicesRef.current[index];
    if (!service) return;

    dispatch({ type: 'START_RESTART_SERVICE', index });
    const targetConfig = service.rawConfig || {
      name: service.name,
      path: service.path || '.',
      command: service.command,
      autoStart: true
    };
    await processManager.restartService(service.name, callbacksRef.current, targetConfig);
  }, [config, dispatch]);

  // 4. Toggle stop / run service handler
  const handleToggleStop = useCallback(async (index: number) => {
    if (!config?.services || config.services.length === 0) return;
    const service = servicesRef.current[index];
    if (!service) return;

    if (service.status === 'running') {
      dispatch({ type: 'PROCESS_STATUS_CHANGED', serviceName: service.name, status: 'stopped' });
      await processManager.stopService(service.name, callbacksRef.current);
    } else {
      dispatch({ type: 'PROCESS_STATUS_CHANGED', serviceName: service.name, status: 'starting' });
      const targetConfig = service.rawConfig || {
        name: service.name,
        path: service.path || '.',
        command: service.command,
        autoStart: true
      };
      await processManager.startService(targetConfig, callbacksRef.current);
    }
  }, [config, dispatch]);

  return {
    handleRestart,
    handleToggleStop
  };
}

