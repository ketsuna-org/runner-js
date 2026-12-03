import { getDocumentsGateway } from '../documents/documents-gateway.js';
import { LocalDocumentsGateway } from '../documents/local-documents.js';
import { PostgresVariableStore } from '../runtime/postgres-variable-store.js';
import { RoutingVariableStore } from '../runtime/routing-variable-store.js';
import os from 'node:os';

import { entitlementFromDiscordRest } from '../scripts/script-bc-extras.js';
import { Hono } from 'hono';
import { getConnInfo } from 'hono/bun';
import { ZodError } from 'zod';

import type { RunnerEnv } from '../config/env.js';
import { createAuthMiddleware } from './auth.js';
import type { RuntimeController } from '../runtime/runtime-controller.js';
import type { LogStore } from '../runtime/log-store.js';
import {
  normalizeScopedStorageKey,
  toScopedReferenceKey,
} from '../runtime/variable-keys.js';
import {
  DiscordUnavailableError,
  isDiscordTokenUnauthorized,
} from '../discord/discord-auth-errors.js';
import { safeEqual } from './safe-equal.js';
import { BackupActionError } from '../scripts/backup-actions.js';
import { runWebSocketTest } from '../runtime/websocket/ws-test.js';

export interface HttpServerDeps {
  env: RunnerEnv;
  runtime: RuntimeController;
  logStore: LogStore;
}

export class HttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, HttpError.prototype);
  }
}

export function createHttpServer(deps: HttpServerDeps): Hono {
  const app = new Hono();

  // CORS and Cache-Control middleware
  app.use('*', async (c, next) => {
    // Sans jeton (runner local en loopback), aucune page web ne doit pouvoir l'appeler : un navigateur
    // envoie toujours Origin sur une requête inter-origine, et le Host détecte le DNS rebinding.
    if (deps.env.apiToken.length === 0) {
      const hostHeader = (c.req.header('host') ?? '').toLowerCase();
      const hostName = hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : hostHeader.split(':')[0];
      // Un navigateur envoie toujours Host : son absence (appel interne, test) n'ouvre rien au web.
      const localHost = hostHeader === '' || ['localhost', '127.0.0.1', '[::1]'].includes(hostName);
      if (c.req.header('origin') || (!localHost && c.req.path !== '/health')) {
        return c.json({ error: 'Browser access is refused: set BOT_CREATOR_API_TOKEN.' }, 403);
      }
    } else {
      c.header('access-control-allow-origin', '*');
    }
    c.header('x-content-type-options', 'nosniff');
    c.header('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
    c.header(
      'access-control-allow-headers',
      'content-type, authorization, x-bot-webhook-secret, x-webhook-secret',
    );
    c.header('cache-control', 'no-store');

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    return next();
  });

  // Auth middleware
  app.use('*', createAuthMiddleware(deps.env.apiToken, deps.env.webHost));

  // Error handler
  app.onError((error, c) => {
    // Blocage d'IP / limite Discord : 503 typé que le Manager sait lire (jamais « jeton invalide »).
    if (error instanceof DiscordUnavailableError) {
      return c.json(
        {
          error: error.message,
          code: error.code,
          retry_after_seconds: error.retryAfterSeconds,
        },
        503,
        { 'retry-after': String(error.retryAfterSeconds) },
      );
    }
    const err = error as Error & { statusCode?: number };
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;
    return c.json(
      {
        error: err.message ?? 'Internal server error',
      },
      statusCode as 400 | 401 | 404 | 409 | 500 | 501,
    );
  });

  app.get('/', (c) =>
    c.json({
      name: 'Bot Creator JS Runner',
      version: deps.env.version,
      engine: 'javascript',
      capabilities: ['js-native', 'in-process'],
    }),
  );

  app.get('/health', (c) =>
    c.json({
      ok: true,
      version: deps.env.version,
      engine: 'javascript',
      runtime: 'bun',
    }),
  );

  app.get('/status', (c) => c.json(buildStatusPayload(deps.runtime)));

  app.get('/metrics', (c) => c.json(buildMetricsPayload(deps.runtime)));

  app.get('/bots/:id/metrics', (c) => {
    const botId = c.req.param('id');
    return c.json(buildBotMetricsPayload(deps.runtime, botId));
  });

  app.get('/logs', (c) => {
    const limitQuery = c.req.query('limit');
    const limit = Number.parseInt(limitQuery ?? '200', 10);
    return c.json({
      lines: deps.logStore.tail(
        Number.isFinite(limit) ? limit : 200,
        c.req.query('audience') === 'internal',
      ),
    });
  });

  app.get('/bots/:id/logs', (c) => {
    const botId = c.req.param('id');
    const limitQuery = c.req.query('limit');
    const limit = Number.parseInt(limitQuery ?? '200', 10);
    return c.json({
      lines: deps.logStore.tailForBot(
        botId,
        Number.isFinite(limit) ? limit : 200,
        c.req.query('audience') === 'internal',
      ),
    });
  });

  app.post('/bots/:id/logs/clear', (c) => {
    const botId = c.req.param('id');
    return c.json({ ok: true, cleared: deps.logStore.clearForBot(botId) });
  });

  app.get('/bots/:id/status', (c) => {
    const botId = c.req.param('id');
    return c.json({
      apiVersion: 2,
      bot: buildBotStatePayload(deps.runtime, botId),
    });
  });

  // Sources WebSocket sortantes : état et compteurs, sans secret ni contenu de message.
  app.get('/bots/:id/websockets/live', (c) => {
    const sources = deps.runtime.webSocketSnapshot(c.req.param('id'));
    return c.json({ apiVersion: 2, running: sources !== null, sources: sources ?? [] });
  });

  // « Tester la connexion » : connexion jetable (20 s, 20 messages), rien n'est conservé. Le Manager envoie la
  // source complète (secrets compris) : la route ne dépend d'aucun bot démarré.
  app.post('/websockets/test', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { source?: unknown; context?: unknown } | null;
    if (!body || typeof body.source !== 'object' || body.source === null) {
      throw new HttpError(400, 'A "source" object is required.');
    }
    const result = await runWebSocketTest(body.source, {
      ssrfGuard: ['true', '1'].includes((process.env.BOT_CREATOR_POOL_MODE ?? '').toLowerCase()),
      context: typeof body.context === 'string' ? body.context.slice(0, 200) : '',
    });
    return c.json({ apiVersion: 2, ...result });
  });

  // « Exécuter maintenant » : lance une tâche planifiée sans remettre son minuteur à zéro.
  app.post('/bots/:id/scheduled/:taskId/run', async (c) => {
    const botId = c.req.param('id');
    const taskId = decodeURIComponent(c.req.param('taskId'));
    const pending = deps.runtime.runScheduledNow(botId, taskId);
    if (pending === null) {
      throw conflict('The bot is not running.');
    }
    const result = await pending;
    if (result.status === 'not_found') {
      throw notFound(`Scheduled task "${taskId}" is not mounted on this bot.`);
    }
    if (result.status === 'busy') {
      throw conflict('The task is already running or every execution slot is taken.');
    }
    if (result.status === 'not_ready') {
      throw conflict('The Discord client is not ready yet.');
    }
    const done = result as Extract<typeof result, { ms: number }>;
    deps.logStore.append('info', `Scheduled task ${taskId} run manually (${done.status}, ${done.ms}ms)`, botId);
    return c.json({ ok: done.status === 'ok', ...done });
  });

  // Sauvegarde d'un serveur à la demande du Manager : créer (nom et type facultatifs) ou restaurer (aperçu par défaut).
  const backupRoute = (action: 'create' | 'restore') => async (c: import('hono').Context) => {
    const botId = c.req.param('id') ?? '';
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const pending = deps.runtime.backupAction(botId, action, {
      guild: String(body.guild ?? ''),
      label: typeof body.label === 'string' ? body.label : undefined,
      auto: body.auto === true,
      backupId: typeof body.backupId === 'string' ? body.backupId : undefined,
      dryRun: body.dryRun === false ? false : true,
    });
    if (pending === undefined) throw conflict('The bot is not running.');
    if (pending === null) throw conflict('The Discord client is not ready yet.');
    try {
      return c.json({ apiVersion: 2, ok: true, ...((await pending) as object) });
    } catch (error) {
      if (error instanceof BackupActionError) {
        const status = { invalid: 400, bad_format: 422, not_found: 404, unavailable: 503, quota: 403, too_many: 409 }[error.code];
        throw new HttpError(status, error.message);
      }
      const message = String((error as Error)?.message ?? error);
      if (/Unknown Guild|Missing Access|Missing Permissions/i.test(message)) throw new HttpError(403, 'The bot cannot reach this server or lacks the permissions.');
      throw error;
    }
  };
  app.post('/bots/:id/backup/create', backupRoute('create'));
  app.post('/bots/:id/backup/restore', backupRoute('restore'));

  app.get('/bots', async (c) => {
    const entries = await deps.runtime.botStore.listAll();
    return c.json({
      bots: entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        syncedAt: entry.syncedAt,
      })),
    });
  });

  app.get('/bots/running-status', (c) => {
    const bots: Record<
      string,
      {
        connected: boolean;
        state: string;
        rssBytes: number | null;
        heapUsedBytes: number | null;
        guildCount: number | null;
        pid: number | null;
        cpuPercent: number | null;
        lastError: string | null;
      }
    > = {};
    for (const state of deps.runtime.listRuntimeStates()) {
      bots[state.botId] = {
        connected: state.state === 'running',
        state: state.state,
        rssBytes: state.baselineRssBytes,
        heapUsedBytes: state.heapUsedBytes,
        guildCount: state.guildCount,
        pid: state.pid,
        cpuPercent:
          state.state === 'running' || state.state === 'starting'
            ? readProcessCpuPercent(`bot:${state.botId}`)
            : null,
        lastError: state.lastError,
      };
    }
    return c.json({ bots });
  });

  app.post('/bots/sync', async (c) => {
    let body: {
      botId?: string;
      botName?: string;
      config?: Record<string, unknown>;
    } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      throw badRequest('Missing or invalid JSON body.');
    }

    const botId = (body.botId ?? '').trim();
    if (!botId) {
      throw badRequest('Missing botId.');
    }

    if (!body.config || typeof body.config !== 'object') {
      throw badRequest('Missing or invalid config payload.');
    }

    try {
      await deps.runtime.syncBot(botId, (body.botName ?? '').trim(), body.config);
      deps.logStore.append('debug', `Synced bot ${botId}`, botId);
      return c.json({ ok: true });
    } catch (error) {
      throw configError(error);
    }
  });

  app.post('/bots/:id/start', async (c) => {
    const botId = c.req.param('id');
    let body: { botName?: string } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }

    try {
      await deps.runtime.startBot(botId, (body.botName ?? '').trim());
      deps.logStore.append('info', `Started bot ${botId}`, botId);
      return c.json(buildStatusPayload(deps.runtime));
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('already running') || error.message.includes('only allows'))
      ) {
        throw conflict(error.message);
      }
      if (isDiscordTokenUnauthorized(error)) {
        throw unauthorized('discord_token_invalid');
      }
      throw error;
    }
  });

  app.post('/bots/:id/stop', async (c) => {
    const botId = c.req.param('id');
    await deps.runtime.stopBot(botId);
    deps.logStore.append('info', `Stopped bot ${botId}`, botId);
    return c.json(buildStatusPayload(deps.runtime));
  });

  app.post('/bots/:id/reload', async (c) => {
    const botId = c.req.param('id');
    let body: { config?: Record<string, unknown> } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }

    try {
      const reloaded = await deps.runtime.reloadBot(botId, body.config);
      return c.json({ ok: true, reloaded });
    } catch (error) {
      throw configError(error);
    }
  });

  app.post('/bots/:id/commands/sync', async (c) => {
    const botId = c.req.param('id');
    let body: {
      commandId?: string;
      command?: Record<string, unknown>;
    } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      throw badRequest('Missing or invalid JSON body.');
    }

    const rawCommand = body.command;
    if (!rawCommand || typeof rawCommand !== 'object') {
      throw badRequest('Missing or invalid command payload.');
    }

    const commandId = (body.commandId ?? (rawCommand as { id?: string }).id ?? '').toString().trim();
    if (!commandId) {
      throw badRequest('Missing commandId.');
    }

    try {
      const parsed = await deps.runtime.upsertCommand(botId, rawCommand, commandId);
      deps.logStore.append('debug', `Synced command "${parsed.name}" (${parsed.id}) for bot ${botId}`, botId);
      return c.json({
        ok: true,
        botId,
        commandId: parsed.id,
        running: deps.runtime.isBotRunning(botId),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('not found')) {
        throw notFound(message);
      }
      throw badRequest(`Invalid command: ${message}`);
    }
  });

  app.post('/bots/:id/commands/delete', async (c) => {
    const botId = c.req.param('id');
    let body: {
      commandId?: string;
    } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      throw badRequest('Missing or invalid JSON body.');
    }

    const commandId = (body.commandId ?? '').toString().trim();
    if (!commandId) {
      throw badRequest('Missing commandId.');
    }

    try {
      await deps.runtime.deleteCommand(botId, commandId);
      deps.logStore.append('debug', `Deleted command "${commandId}" for bot ${botId}`, botId);
      return c.json({
        ok: true,
        botId,
        commandId,
        running: deps.runtime.isBotRunning(botId),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('not found')) {
        throw notFound(message);
      }
      throw badRequest(`Failed to delete command: ${message}`);
    }
  });

  app.post('/bots/:id/workflows/sync', async (c) => {
    const botId = c.req.param('id');
    let body: { workflowName?: unknown; workflow?: unknown } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      throw badRequest('Missing or invalid JSON body.');
    }

    const workflow = body.workflow;
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
      throw badRequest('Missing or invalid workflow payload.');
    }

    // Même tolérance que le Manager : à défaut de clé explicite, le nom du workflow fait foi.
    const workflowName = (
      typeof body.workflowName === 'string' && body.workflowName.trim()
        ? body.workflowName
        : String((workflow as { name?: unknown }).name ?? '')
    ).trim();
    if (!workflowName) {
      throw badRequest('Missing workflowName.');
    }

    try {
      await deps.runtime.upsertWorkflow(botId, workflowName, workflow as Record<string, unknown>);
    } catch (error) {
      throw workflowError(error);
    }
    deps.logStore.append('debug', `Synced workflow "${workflowName}" for bot ${botId}`, botId);
    return c.json({
      ok: true,
      botId,
      workflowName,
      running: deps.runtime.isBotRunning(botId),
    });
  });

  app.post('/bots/:id/workflows/delete', async (c) => {
    const botId = c.req.param('id');
    let body: { workflowName?: unknown } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      throw badRequest('Missing or invalid JSON body.');
    }

    const workflowName = typeof body.workflowName === 'string' ? body.workflowName.trim() : '';
    if (!workflowName) {
      throw badRequest('Missing workflowName.');
    }

    try {
      await deps.runtime.deleteWorkflow(botId, workflowName);
    } catch (error) {
      throw workflowError(error);
    }
    deps.logStore.append('debug', `Deleted workflow "${workflowName}" for bot ${botId}`, botId);
    return c.json({
      ok: true,
      botId,
      workflowName,
      running: deps.runtime.isBotRunning(botId),
    });
  });

  app.get('/pool/config', (c) =>
    c.json({
      max_bots: deps.env.poolMaxBots,
    }),
  );

  app.patch('/pool/config', async (c) => {
    let body: { max_bots?: number | string } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const parsed =
      typeof body.max_bots === 'number'
        ? body.max_bots
        : Number.parseInt(String(body.max_bots ?? ''), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw badRequest('Invalid max_bots value.');
    }
    deps.env.poolMaxBots = parsed;
    deps.runtime.setMaxBots(parsed);
    return c.json({ max_bots: deps.env.poolMaxBots });
  });

  app.post('/pool/drain', async (c) => {
    const stopped = await deps.runtime.drainAllBots();
    deps.logStore.append('info', `Drained ${stopped} bot(s)`);
    return c.json({ stopped });
  });

  app.post('/shared-database/probe', async (c) => {
    let url = '';
    try {
      url = String(((await c.req.json()) as { url?: string })?.url ?? '').trim();
    } catch {
      url = '';
    }
    if (!url) {
      throw badRequest('Missing url.');
    }
    const started = Date.now();
    try {
      const version = await PostgresVariableStore.probe(url);
      return c.json({ ok: true, version: version.split(' ')[0], ms: Date.now() - started });
    } catch (error) {
      // Pas de détail du serveur (adresse, identifiants) dans la réponse.
      return c.json({ ok: false, error: error instanceof Error ? error.name : 'Error' });
    }
  });

  app.post('/bots/:id/shared-database/copy', async (c) => {
    const botId = c.req.param('id');
    let url = '';
    try {
      url = String(((await c.req.json()) as { url?: string })?.url ?? '').trim();
    } catch {
      url = '';
    }
    if (!url) {
      throw badRequest('Missing url.');
    }
    const store = deps.runtime.variableStore;
    const variables = store instanceof RoutingVariableStore ? await store.copyBaseToShared(botId, url) : 0;
    const gateway = getDocumentsGateway();
    const documents = gateway instanceof LocalDocumentsGateway ? await gateway.copyToSharedDatabase(botId, url) : 0;
    return c.json({ ok: true, variables, documents });
  });

  app.get('/bots/:id/variables/global', async (c) => {
    const botId = c.req.param('id');
    const variables = await deps.runtime.getMergedGlobalVariables(botId);
    return c.json({ botId, variables });
  });

  app.post('/bots/:id/variables/global/set', async (c) => {
    const botId = c.req.param('id');
    let body: { key?: string; value?: unknown } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const key = (body.key ?? '').trim();
    if (!key) {
      throw badRequest('Missing key.');
    }
    await deps.runtime.upsertGlobalVariable(botId, key, body.value);
    return c.json({ ok: true });
  });

  app.post('/bots/:id/variables/global/rename', async (c) => {
    const botId = c.req.param('id');
    let body: { oldKey?: string; newKey?: string } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const oldKey = (body.oldKey ?? '').trim();
    const newKey = (body.newKey ?? '').trim();
    if (!oldKey || !newKey) {
      throw badRequest('Missing oldKey or newKey.');
    }
    await deps.runtime.renameGlobalVariable(botId, oldKey, newKey);
    return c.json({ ok: true });
  });

  app.post('/bots/:id/variables/global/remove', async (c) => {
    const botId = c.req.param('id');
    let body: { key?: string } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const key = (body.key ?? '').trim();
    if (!key) {
      throw badRequest('Missing key.');
    }
    await deps.runtime.removeGlobalVariable(botId, key);
    return c.json({ ok: true });
  });

  app.get('/bots/:id/variables/scoped-definitions', async (c) => {
    const botId = c.req.param('id');
    const entry = await deps.runtime.requireBotEntry(botId);
    return c.json({
      botId,
      definitions: entry.config.scopedVariableDefinitions,
    });
  });

  app.post('/bots/:id/variables/scoped-definitions/set', async (c) => {
    const botId = c.req.param('id');
    let body: {
      scope?: string;
      key?: string;
      defaultValue?: unknown;
      valueType?: string;
    } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const scope = (body.scope ?? '').trim();
    const key = normalizeScopedStorageKey((body.key ?? '').toString());
    if (!scope || !key) {
      throw badRequest('Missing scope or key.');
    }
    await deps.runtime.upsertScopedVariableDefinition(
      botId,
      key,
      scope,
      body.defaultValue,
      // Absent : le type déjà enregistré est conservé (voir le contrôleur).
      body.valueType === undefined ? undefined : String(body.valueType),
    );
    return c.json({ ok: true });
  });

  app.post('/bots/:id/variables/scoped-definitions/remove', async (c) => {
    const botId = c.req.param('id');
    let body: {
      key?: string;
      scope?: string;
      purgeStoredValues?: boolean;
    } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const key = normalizeScopedStorageKey((body.key ?? '').toString());
    if (!key) {
      throw badRequest('Missing key.');
    }
    const scope = (body.scope ?? '').trim();
    await deps.runtime.deleteScopedVariableDefinition(
      botId,
      key,
      scope || undefined,
      body.purgeStoredValues === true,
    );
    return c.json({ ok: true });
  });

  app.get('/bots/:id/variables/scoped-values', async (c) => {
    const botId = c.req.param('id');
    const entry = await deps.runtime.requireBotEntry(botId);
    const scope = (c.req.query('scope') ?? '').trim();
    const keyRaw = (c.req.query('key') ?? '').trim();
    if (!scope || !keyRaw) {
      throw badRequest('Missing scope or key query parameter.');
    }

    const storageKey = normalizeScopedStorageKey(keyRaw);
    const legacyKey = toScopedReferenceKey(storageKey);
    const contextIds = new Set(
      await deps.runtime.variableStore.listContextIds(botId, scope, storageKey),
    );
    if (legacyKey !== storageKey) {
      for (const contextId of await deps.runtime.variableStore.listContextIds(
        botId,
        scope,
        legacyKey,
      )) {
        contextIds.add(contextId);
      }
    }

    const values: Record<string, unknown> = {};
    for (const contextId of [...contextIds].sort()) {
      let value = await deps.runtime.variableStore.getScopedVariable(
        botId,
        scope,
        contextId,
        storageKey,
      );
      if (value == null && legacyKey !== storageKey) {
        value = await deps.runtime.variableStore.getScopedVariable(
          botId,
          scope,
          contextId,
          legacyKey,
        );
      }
      if (isMissingOrEmpty(value)) {
        const defaultValue = defaultValueFor(
          entry.config.scopedVariableDefinitions,
          scope,
          storageKey,
        );
        if (defaultValue != null) {
          value = defaultValue;
        }
      }
      if (value != null) {
        values[contextId] = value;
      }
    }

    return c.json({ botId, scope, key: storageKey, values });
  });

  const handleScopedValueSet = async (c: import('hono').Context) => {
    const botId = c.req.param('id') ?? '';
    await deps.runtime.requireBotEntry(botId);
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const scope = String(body.scope ?? '').trim();
    const keyRaw = String(body.key ?? '').trim();
    const contextId = resolveContextIdFromBody(scope, body);
    if (!scope || !keyRaw || !contextId) {
      throw badRequest('Missing scope, key, or contextId.');
    }
    const storageKey = normalizeScopedStorageKey(keyRaw);
    await deps.runtime.variableStore.setScopedVariable(
      botId,
      scope,
      contextId,
      storageKey,
      body.value,
    );
    // Hors scripts : le runner du bot n'a pas vu l'écriture (variable de préfixe mise en cache).
    deps.runtime.notifyVariableWrite(botId, storageKey);
    return c.json({ ok: true });
  };

  app.post('/bots/:id/variables/scoped-values/set', handleScopedValueSet);
  app.post('/bots/:id/variables/scoped/set', handleScopedValueSet);

  const handleScopedValueRemove = async (c: import('hono').Context) => {
    const botId = c.req.param('id') ?? '';
    await deps.runtime.requireBotEntry(botId);
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const scope = String(body.scope ?? '').trim();
    const keyRaw = String(body.key ?? '').trim();
    const contextId = resolveContextIdFromBody(scope, body);
    if (!scope || !keyRaw || !contextId) {
      throw badRequest('Missing scope, key, or contextId.');
    }
    const storageKey = normalizeScopedStorageKey(keyRaw);
    await deps.runtime.variableStore.removeScopedVariable(
      botId,
      scope,
      contextId,
      storageKey,
    );
    deps.runtime.notifyVariableWrite(botId, storageKey);
    return c.json({ ok: true });
  };

  app.post('/bots/:id/variables/scoped-values/remove', handleScopedValueRemove);
  app.post('/bots/:id/variables/scoped/remove', handleScopedValueRemove);

  // Événement de droit (Webhook Events de Discord) relayé par le Manager : `{event, entitlement}`.
  app.post('/bots/:id/discord-events', async (c) => {
    const botId = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { event?: unknown; entitlement?: unknown } | null;
    const event = typeof body?.event === 'string' ? body.event : '';
    if (!['entitlementCreate', 'entitlementUpdate', 'entitlementDelete'].includes(event)) {
      throw badRequest('Unsupported event.');
    }
    if (!body?.entitlement || typeof body.entitlement !== 'object') {
      throw badRequest('Missing entitlement.');
    }
    if (!deps.runtime.isBotRunning(botId)) {
      throw conflict(`Bot "${botId}" is not running.`);
    }
    const handled = await deps.runtime.triggerEntitlementEvent(
      botId,
      event,
      entitlementFromDiscordRest(body.entitlement as Record<string, unknown>, event === 'entitlementDelete'),
    );
    return c.json({ ok: true, botId, handled });
  });

  // Alerte d'une automatisation par serveur relayée par le Manager : `{automation: {title, link, ...}}`.
  app.post('/bots/:id/automation-alert', async (c) => {
    const botId = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { automation?: unknown } | null;
    const raw = body?.automation;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw badRequest('Missing automation.');
    }
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string') values[key] = value;
    }
    if (!deps.runtime.isBotRunning(botId)) {
      throw conflict(`Bot "${botId}" is not running.`);
    }
    const handled = await deps.runtime.triggerAutomationAlert(botId, values);
    return c.json({ ok: true, botId, handled });
  });

  // `{.+}` : un chemin de webhook peut porter des « / » (`topgg/vote`), le Manager les relaie tels quels.
  app.post('/bots/:id/inbound/:pathKey{.+}', async (c) => {
    const botId = c.req.param('id');
    const pathKey = c.req.param('pathKey').replace(/\/+$/, '');
    const entry = await deps.runtime.botStore.load(botId);
    if (!entry) {
      throw notFound(`Bot "${botId}" not found.`);
    }

    const webhook = (entry.config.primaryInstance === false ? [] : entry.config.inboundWebhooks ?? []).find(
      (candidate) =>
        candidate.path.trim().toLowerCase() === pathKey.trim().toLowerCase() &&
        candidate.enabled !== false,
    );

    if (!webhook) {
      throw notFound('Inbound webhook path not found.');
    }

    const expectedSecret = (webhook.secret ?? '').trim();
    // FAIL CLOSED. A webhook without a secret used to be accepted without any
    // check at all: the secret was the only credential of this route (auth.ts
    // deliberately skips the Bearer token for /inbound/), so an empty secret
    // meant "anyone who can reach this port can run the bot's script" — in a
    // process that hosts EVERY bot of the node. The configuration can reach
    // that state on its own: bot-store.ts strips secrets before writing the
    // config to disk, so a restarted runner that has not been re-pushed yet
    // holds an empty secret. Refusing is louder and reversible; accepting
    // silently is neither.
    if (expectedSecret.length === 0) {
      throw unauthorized(
        'Inbound webhook has no secret configured; set one before calling this route.',
      );
    }
    const providedSecret = (
      c.req.header('x-bot-webhook-secret') ??
      c.req.header('x-webhook-secret') ??
      c.req.query('secret') ??
      ''
    ).trim();

    if (!safeEqual(providedSecret, expectedSecret)) {
      throw unauthorized('Invalid webhook secret.');
    }

    if (!deps.runtime.isBotRunning(botId)) {
      throw conflict(`Bot "${botId}" is not running.`);
    }

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(c.req.header())) {
      if (typeof value === 'string') {
        headers[key] = value;
      }
    }

    let parsedBody: unknown = undefined;
    try {
      parsedBody = await c.req.json();
    } catch {
      try {
        parsedBody = await c.req.text();
      } catch {
        parsedBody = undefined;
      }
    }

    // Comme le runner Dart : l'IP est celle de la connexion (le proxy devant le runner, le cas échéant)
    // et l'identifiant de requête vient de `x-request-id`.
    let sourceIp = 'unknown';
    try {
      sourceIp = getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      // Hors Bun.serve (tests, autre hôte) : pas d'adresse de connexion connue.
    }
    await deps.runtime.triggerInboundWebhook(botId, pathKey, parsedBody, headers, {
      sourceIp,
      requestId: c.req.header('x-request-id') ?? '',
    });

    return c.json({
      ok: true,
      botId,
      path: pathKey,
      handlerId: webhook.id,
    });
  });

  return app;
}

function buildStatusPayload(runtime: RuntimeController) {
  return {
    apiVersion: 2,
    running: runtime.isRunning,
    runningCount: runtime.runningCount,
    bots: runtime.listRuntimeStates().map((state) => serializeBotRuntimeState(state)),
  };
}

function serializeBotRuntimeState(state: ReturnType<RuntimeController['listRuntimeStates']>[number]) {
  return {
    botId: state.botId,
    botName: state.botName,
    state: state.state,
    lastSeenAt: state.lastSeenAt,
    lastError: state.lastError,
    baselineRssBytes: state.baselineRssBytes,
    heapUsedBytes: state.heapUsedBytes,
    guildCount: state.guildCount,
    pid: state.pid,
    discordRest: state.discordRest,
  };
}

function buildMetricsPayload(runtime: RuntimeController) {
  const memory = process.memoryUsage();
  const totalWorkerRssBytes = runtime.aggregateWorkerRssBytes();
  return {
    apiVersion: 2,
    running: runtime.isRunning,
    runningCount: runtime.runningCount,
    rssBytes: memory.rss + totalWorkerRssBytes,
    mainRssBytes: memory.rss,
    totalWorkerRssBytes,
    cpuPercent: readCpuPercent(),
    processCpuPercent: readProcessCpuPercent('metrics'),
    bots: runtime.listRuntimeStates(),
  };
}

function buildBotMetricsPayload(runtime: RuntimeController, botId: string) {
  const botState = runtime.runtimeStateForBot(botId);
  const botRunning = botState.state === 'running' || botState.state === 'starting';
  const memory = process.memoryUsage();

  return {
    apiVersion: 2,
    running: runtime.isRunning,
    runningCount: runtime.runningCount,
    rssBytes: botRunning ? (botState.baselineRssBytes ?? memory.rss) : null,
    // CPU du processus runner-js lui-même (sur desktop : un processus par bot,
    // donc c'est le CPU du bot), pas celui de la machine entière.
    cpuPercent: botRunning ? readProcessCpuPercent(`bot:${botId}`) : null,
    processCpuPercent: botRunning ? readProcessCpuPercent(`bot:${botId}`) : null,
    bots: [botState],
  };
}

function buildBotStatePayload(runtime: RuntimeController, botId: string) {
  return runtime.runtimeStateForBot(botId);
}

let lastCpu = { idle: 0, total: 0 };

// Une fenêtre de mesure par appelant : deux lecteurs qui interrogent en même
// temps ne se volent pas leurs deltas.
const processCpuMarks = new Map<
  string,
  { usage: NodeJS.CpuUsage; at: number; last: number | null }
>();

/**
 * CPU de CE processus en % de la machine (100 = tous les cœurs, comme le runner Dart), mesuré depuis
 * l'appel précédent de la même clé. null à la première lecture ou si la
 * fenêtre est trop courte (< 250 ms) pour être fiable.
 */
export function readProcessCpuPercent(key: string): number | null {
  const now = Date.now();
  const usage = process.cpuUsage();
  const mark = processCpuMarks.get(key);
  if (!mark) {
    processCpuMarks.set(key, { usage, at: now, last: null });
    return null;
  }
  const elapsedMs = now - mark.at;
  if (elapsedMs < 250) {
    return mark.last;
  }
  const usedMicros =
    usage.user - mark.usage.user + (usage.system - mark.usage.system);
  // En % de la MACHINE (comme la mesure du runner Dart) : 100 = tous les cœurs.
  const cores = Math.max(1, os.cpus().length);
  const pct = Number(
    Math.min(100, (usedMicros / 1000 / elapsedMs / cores) * 100).toFixed(2),
  );
  processCpuMarks.set(key, { usage, at: now, last: pct });
  return pct;
}

function readCpuPercent(): number | null {
  const cpus = os.cpus();
  if (cpus.length === 0) {
    return null;
  }

  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }

  const idleDelta = idle - lastCpu.idle;
  const totalDelta = total - lastCpu.total;
  lastCpu = { idle, total };

  if (totalDelta <= 0) {
    return null;
  }

  return Number((((totalDelta - idleDelta) / totalDelta) * 100).toFixed(2));
}

function badRequest(message: string): HttpError {
  return new HttpError(400, message);
}

function conflict(message: string): HttpError {
  return new HttpError(409, message);
}

function notFound(message: string): HttpError {
  return new HttpError(404, message);
}

function unauthorized(message: string): HttpError {
  return new HttpError(401, message);
}

/**
 * Un bot absent du nœud garde son 404 (porté par l'erreur ; le Manager retombe alors sur une
 * synchro complète). Un échec de rechargement ou de disque n'est pas une charge utile invalide :
 * il garde son statut 500.
 */
function workflowError(error: unknown): Error {
  if (error instanceof ZodError) {
    return badRequest(`Invalid workflow: ${describeZodError(error)}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function isMissingOrEmpty(value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  return false;
}

function defaultValueFor(
  definitions: Array<Record<string, unknown>>,
  scope: string,
  storageKey: string,
): unknown {
  for (const def of definitions) {
    const defKey = normalizeScopedStorageKey(String(def.key ?? ''));
    const defScope = String(def.scope ?? '').trim();
    if (defKey !== storageKey || defScope !== scope.trim()) {
      continue;
    }
    const defaultValue = def.defaultValue;
    if (defaultValue == null) {
      return null;
    }
    if (typeof defaultValue === 'string' && defaultValue.trim().length === 0) {
      return null;
    }
    return defaultValue;
  }
  return null;
}

function resolveContextIdFromBody(scope: string, body: Record<string, unknown>): string {
  const direct = typeof body.contextId === 'string' ? body.contextId.trim() : '';
  if (direct) {
    return direct;
  }
  const scopeId = (
    (typeof body.scope_id === 'string' ? body.scope_id : '') ||
    (typeof body.scopeId === 'string' ? body.scopeId : '')
  ).trim();
  const scopeAuxId = (
    (typeof body.scope_aux_id === 'string' ? body.scope_aux_id : '') ||
    (typeof body.scopeAuxId === 'string' ? body.scopeAuxId : '')
  ).trim();

  if (scope === 'guildMember') {
    if (scopeId && scopeAuxId) {
      return `${scopeId}:${scopeAuxId}`;
    }
    return scopeId;
  }
  return scopeId;
}


const STORAGE_ERROR_CODES = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EIO', 'EMFILE', 'EPERM']);

/** One readable line per problem ("commands[1].script: Required") instead of the raw issue array. */
export function describeZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path
        .map((part, index) => (typeof part === 'number' ? `[${part}]` : index === 0 ? part : `.${part}`))
        .join('');
      return where ? `${where}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

/**
 * A bad config is the caller's fault (400). A disk or permission failure while saving is the runner's
 * own problem and must not be reported as "Invalid config".
 */
function configError(error: unknown): Error {
  if (error instanceof DiscordUnavailableError) {
    return error;
  }
  if (error instanceof ZodError) {
    return badRequest(`Invalid config: ${describeZodError(error)}`);
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && STORAGE_ERROR_CODES.has(code)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const message = error instanceof Error ? error.message : String(error);
  return badRequest(`Invalid config: ${message}`);
}
