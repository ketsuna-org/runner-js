import { describe, expect, it } from 'bun:test';

import { createHttpServer } from '../src/http/server.js';
import type { RuntimeController } from '../src/runtime/runtime-controller.js';
import type { LogStore } from '../src/runtime/log-store.js';
import type { RunnerEnv } from '../src/config/env.js';

describe('running-status endpoint', () => {
  it('reports connected only for bots in the supervisor state map', async () => {
    const runtime = {
      listRuntimeStates: () => [
        {
          botId: 'running-bot',
          botName: 'Running Bot',
          state: 'running',
          lastSeenAt: null,
          lastError: null,
          baselineRssBytes: null,
          heapUsedBytes: 4_000_000,
          guildCount: 2,
          pid: null,
        },
        {
          botId: 'stopped-bot',
          botName: 'Stopped Bot',
          state: 'stopped',
          lastSeenAt: null,
          lastError: 'fatal',
          baselineRssBytes: null,
          heapUsedBytes: null,
          guildCount: null,
          pid: null,
        },
      ],
    } as unknown as RuntimeController;

    const env = {
      version: 'test',
      apiToken: '',
      webHost: '127.0.0.1',
    } as RunnerEnv;

    const app = createHttpServer({
      env,
      runtime,
      logStore: { tail: () => [], tailForBot: () => [] } as unknown as LogStore,
    });

    const response = await app.request('/bots/running-status');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      bots: {
        'running-bot': {
          connected: true,
          state: 'running',
          rssBytes: null,
          heapUsedBytes: 4_000_000,
          guildCount: 2,
          pid: null,
          cpuPercent: null,
          lastError: null,
        },
        'stopped-bot': {
          connected: false,
          state: 'stopped',
          rssBytes: null,
          heapUsedBytes: null,
          guildCount: null,
          pid: null,
          cpuPercent: null,
          lastError: 'fatal',
        },
      },
    });
  });

  it('reports metrics for error-state bots in running-status', async () => {
    const runtime = {
      listRuntimeStates: () => [
        {
          botId: 'error-bot',
          botName: 'Error Bot',
          state: 'error',
          lastSeenAt: null,
          lastError: 'Disallowed intents (4014)',
          baselineRssBytes: null,
          heapUsedBytes: 2_000_000,
          guildCount: 0,
          pid: null,
        },
      ],
    } as unknown as RuntimeController;

    const env = {
      version: 'test',
      apiToken: '',
      webHost: '127.0.0.1',
    } as RunnerEnv;

    const app = createHttpServer({
      env,
      runtime,
      logStore: { tail: () => [], tailForBot: () => [] } as unknown as LogStore,
    });

    const response = await app.request('/bots/running-status');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      bots: {
        'error-bot': {
          connected: false,
          state: 'error',
          rssBytes: null,
          heapUsedBytes: 2_000_000,
          guildCount: 0,
          pid: null,
          cpuPercent: null,
          lastError: 'Disallowed intents (4014)',
        },
      },
    });
  });
});
