import { getCommandStatsShipper } from '../runtime/command-stats-shipper.js';
import type { EntitlementLike } from '../scripts/script-bc-extras.js';
import path from 'node:path';

import { Client, Events } from 'discord.js';

import type { CommandHandler, JsBotConfig } from '../config/js-bot-config.js';
import {
  buildEffectiveIntentsMap,
  buildSafeFallbackIntentsMap,
  describePortalSyncFailure,
  getLastKnownPortalIntents,
  rememberPortalIntents,
  fetchPortalEnabledPrivilegedIntents,
  intentsMapsEqual,
} from '../discord/application-intent-sync.js';
import { buildDiscordClientOptions } from '../discord/discord-client-options.js';
import {
  DiscordRestStats,
  attachRestObservers,
  type RestEventSource,
} from '../discord/rest-observability.js';
import {
  DiscordTokenUnauthorizedError,
  DiscordUnavailableError,
  asDiscordUnavailable,
  discordIpBlockRemainingMs,
  formatGatewayCloseMessage,
  isDiscordGatewayShardingRequiredClose,
  isDiscordGatewayDisallowedIntentsClose,
  isDiscordGatewayFatalClose,
  isDiscordTokenUnauthorized,
} from '../discord/discord-auth-errors.js';
import { discordRest, removeStaleSlashCommands } from '../discord/command-registerer.js';
import {
  HandlerRegistry,
  type CommandEventName,
  type CommandEventPayload,
  type WebhookRequestMeta,
} from '../discord/handler-registry.js';
import { applyPresence, presenceTextScript, stopPresenceRotation } from '../discord/presence.js';
import { ScriptExecutor } from '../scripts/script-executor.js';
import { mergeScopedVariableDefinitions } from '../runtime/scoped-context.js';
import type { VariableDatabase } from '../runtime/variable-database.js';
import { createBackupFile, restoreBackupFile } from '../scripts/backup-actions.js';
import { getFilesGateway } from '../files/files-gateway.js';
import { DatabaseManager } from '../runtime/database-manager.js';
import { MusicManager } from '../runtime/music/music-manager.js';
import { ConsentStore } from '../runtime/voice/consent.js';
import { WebSocketSourceManager } from '../runtime/websocket/ws-manager.js';
import { parseWebSocketSources } from '../runtime/websocket/ws-source.js';
import { VoiceRecorderManager, defaultRecorderDeps } from '../runtime/voice/voice-recorder.js';
import type { LogMeta, LogOrigin } from '../runtime/log-store.js';
import {
  FileStartupGuard,
  FileScheduleState,
  ScheduledTasks,
  type RunNowResult,
  type ScheduledSnapshot,
  type ScheduledTaskEntry,
  type TaskRunOutcome,
} from '../runtime/scheduled-tasks.js';

/** Nom de fichier sûr pour un identifiant de bot (même règle que le stockage des configurations). */
function safeSegment(value: string): string {
  return value.replace(/[^\w-]/g, '_');
}

export interface JsDiscordRunnerOptions {
  /**
   * Dossier d'état du nœud (marqueurs de `runOnStart`). Absent = aucun marqueur : un `runOnStart` interrompu
   * par un crash se rejoue au redémarrage suivant.
   */
  stateDir?: string;
}

export class JsDiscordRunner {
  private client: Client | null = null;
  private registry: HandlerRegistry | null = null;
  private executor: ScriptExecutor | null = null;
  private databaseManager: DatabaseManager | null = null;
  private music: MusicManager | null = null;
  private recorder: VoiceRecorderManager | null = null;
  /**
   * Sources WebSocket sortantes : comme le planificateur, elles survivent à la reconnexion Discord et ne
   * s'arrêtent qu'avec le bot.
   */
  private readonly webSockets: WebSocketSourceManager;
  private startedAt: string | null = null;
  private lastError: string | null = null;
  private effectiveIntents: Record<string, boolean> = {};
  private guildCount = 0;
  private fatalDisconnectHandled = false;
  /**
   * Tâches planifiées : l'état (échéances, `runOnStart` déjà joué, exécutions en vol) vit ici, pas dans le
   * registre, recréé à chaque `start()` : une reconnexion pour changement d'intents ne remet rien à zéro.
   */
  private readonly scheduler: ScheduledTasks;
  /** Vrai pendant le `start()` d'une reconnexion décidée par `reload()` : le planificateur est alors conservé. */
  private reconnecting = false;

  constructor(
    private readonly botId: string,
    private config: JsBotConfig,
    private readonly variableStore: VariableDatabase,
    private readonly onLog: (
      level: 'info' | 'warn' | 'error' | 'debug',
      message: string,
      origin?: LogOrigin,
      meta?: LogMeta,
    ) => void,
    private readonly onFatalDisconnect?: (reason: string) => void,
    /**
     * Compteurs REST du bot, fournis par le superviseur : le runner est recréé à chaque démarrage,
     * les compteurs doivent survivre aux redémarrages.
     */
    private readonly restStats: DiscordRestStats = new DiscordRestStats(),
    options: JsDiscordRunnerOptions = {},
  ) {
    this.webSockets = new WebSocketSourceManager({
      botId,
      // Nœud hébergé (mode pool) : adresses privées refusées. Un bot sur sa propre machine peut viser son réseau.
      ssrfGuard: ['true', '1'].includes((process.env.BOT_CREATOR_POOL_MODE ?? '').toLowerCase()),
      onEvent: async (source, event) => {
        const registry = this.registry;
        if (!registry) throw new Error('the bot is not running');
        await registry.runWebSocketEvent(source.script, event);
      },
      log: (message) => this.onLog('info', message, 'script'),
    });
    this.scheduler = new ScheduledTasks({
      run: (entry) => this.runScheduledEntry(entry),
      // Prêt = client connecté ET registre monté (pas pendant une reconnexion).
      isReady: () => this.client?.isReady() === true && this.registry !== null,
      // Un tir toutes les minutes au plus par tâche : le volume suit les échéances, pas le trafic.
      log: (level, message) => this.onLog(level, message, 'script'),
      stateStore: options.stateDir
        ? new FileScheduleState(path.join(options.stateDir, 'scheduled-state', `${safeSegment(botId)}.json`))
        : undefined,
      startupGuard: options.stateDir
        ? new FileStartupGuard(path.join(options.stateDir, 'scheduled-start', safeSegment(botId)))
        : undefined,
    });
  }

  /** Évalue les `${...}` d'un texte de statut avec les mêmes globaux que les scripts (client, config, variables…). */
  private presenceEvaluator(): (text: string) => Promise<string> {
    return async (text) => {
      const executor = this.executor;
      const client = this.client;
      if (!executor || !client) {
        return text;
      }
      const result = await executor.execute(
        presenceTextScript(text),
        // Un statut n'appartient à aucun serveur: `guild` y est le total de tous les serveurs du bot
        // (`guild.memberCount` = membres cumulés, `guild.count` = nombre de serveurs).
        { client, config: this.config, variables: {}, guild: presenceGuildTotals(client) as never },
        {
          log: (...args) => this.onLog('debug', args.map(String).join(' '), 'script'),
          info: (...args) => this.onLog('debug', args.map(String).join(' '), 'script'),
          warn: (...args) => this.onLog('warn', args.map(String).join(' '), 'script'),
          error: (...args) => this.onLog('warn', args.map(String).join(' '), 'script'),
          debug: (...args) => this.onLog('debug', args.map(String).join(' '), 'script'),
        },
        5000,
      );
      return String(result ?? '');
    };
  }

  getGuildCount(): number {
    return this.guildCount;
  }

  /** Tâches planifiées du bot (prochaine échéance, dernier résultat) pour `/bots/:id/status`. */
  getScheduledSnapshot(): ScheduledSnapshot {
    return this.scheduler.snapshot();
  }

  /** État des sources WebSocket pour `GET /bots/:id/websockets/live` (jamais de secret ni de message). */
  getWebSocketSnapshot(): Array<Record<string, unknown>> {
    return this.webSockets.snapshot();
  }

  /** Sauvegarde d'un serveur demandée par le Manager (écrans de l'app et du Studio) ; null si le client n'est pas prêt. */
  backupAction(
    action: 'create' | 'restore',
    options: { guild: string; label?: string; auto?: boolean; backupId?: string; dryRun?: boolean },
  ): Promise<unknown> | null {
    const client = this.client;
    if (!client || !client.isReady()) return null;
    return action === 'create'
      ? createBackupFile(client, getFilesGateway(), this.botId, options)
      : restoreBackupFile(client, getFilesGateway(), this.botId, { guild: options.guild, backupId: options.backupId ?? '', dryRun: options.dryRun });
  }

  /** « Exécuter maintenant » : une tâche planifiée tout de suite, sans toucher à son minuteur. */
  runScheduledNow(taskId: string): Promise<RunNowResult> {
    return this.scheduler.runNow(taskId);
  }

  private async runScheduledEntry(entry: ScheduledTaskEntry): Promise<TaskRunOutcome> {
    const registry = this.registry;
    if (!registry) {
      return { ok: false, ms: 0, error: 'the bot is not running' };
    }
    return registry.runScheduled(entry);
  }

  /** Process V8 heap used bytes while the bot is running. */
  getHeapUsedBytes(): number | null {
    return this.executor?.getHeapUsedBytes() ?? null;
  }

  private async resolveEffectiveIntents(config: JsBotConfig = this.config): Promise<Record<string, boolean>> {
    const warnings: string[] = [];
    try {
      const portalSync = await fetchPortalEnabledPrivilegedIntents(config.token, {
        onInvalidResponse: (info) => this.restStats.recordInvalidResponse(info),
      });
      rememberPortalIntents(this.botId, portalSync.enabled);
      const effective = buildEffectiveIntentsMap(config, portalSync.enabled, warnings);
      for (const warning of warnings) {
        this.onLog('warn', `Intent warning: ${warning}`);
      }
      return effective;
    } catch (error) {
      if (isDiscordTokenUnauthorized(error)) {
        throw error instanceof DiscordTokenUnauthorizedError
          ? error
          : new DiscordTokenUnauthorizedError(
              'Discord bot token is invalid or unauthorized while resolving intents',
              { cause: error },
            );
      }
      const effective = buildSafeFallbackIntentsMap(config, warnings, {
        cause: describePortalSyncFailure(error),
        lastKnown: getLastKnownPortalIntents(this.botId),
      });
      for (const warning of warnings) {
        this.onLog('warn', `Intent warning: ${warning}`);
      }
      return effective;
    }
  }

  private enabledIntentNames(): string[] {
    return Object.entries(this.effectiveIntents)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name);
  }

  private mountGatewayLifecycleHandlers(): void {
    if (!this.client) {
      return;
    }

    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      const code = event.code;
      const detail = formatGatewayCloseMessage(code, event.reason);
      let fullDetail = `Shard ${shardId}: ${detail}`;
      if (code === 4011 && this.config.autoSharding !== true) {
        fullDetail +=
          ' — this bot is in too many servers for a single shard (2,500 max). Sharding is included in paid plans: enable "automatic sharding" on a paid plan.';
      }
      this.lastError = fullDetail;

      if (isDiscordGatewayDisallowedIntentsClose(code, event.reason)) {
        this.onLog('warn', fullDetail);
        void this.handleDisallowedIntentsDisconnect(fullDetail);
        return;
      }

      this.onLog('error', fullDetail);
      if (isDiscordGatewayShardingRequiredClose(code, event.reason)) {
        this.onLog(
          'error',
          this.config.autoSharding === false
            ? 'Discord requires sharding (close code 4011): this bot is in more than 2,500 servers. Sharding is available on paid plans.'
            : 'Discord requires more shards (close code 4011): restart the bot to open the recommended number of shards.',
        );
      }
      if (isDiscordGatewayFatalClose(code, event.reason)) {
        void this.handleFatalDisconnect(fullDetail);
      }
    });

    this.client.on(Events.Invalidated, () => {
      const detail = 'Discord session invalidated';
      this.lastError = detail;
      this.onLog('error', detail);
      void this.handleFatalDisconnect(detail);
    });
  }

  private async handleDisallowedIntentsDisconnect(reason: string): Promise<void> {
    if (this.fatalDisconnectHandled) {
      return;
    }
    this.fatalDisconnectHandled = true;
    await this.stop();
    this.onFatalDisconnect?.(reason);
  }

  private async handleFatalDisconnect(reason: string): Promise<void> {
    if (this.fatalDisconnectHandled) {
      return;
    }
    this.fatalDisconnectHandled = true;
    this.onLog('error', `Fatal gateway disconnect — stopping bot: ${reason}`);
    await this.stop();
    this.onFatalDisconnect?.(reason);
  }

  async start(): Promise<void> {
    await this.teardown(this.reconnecting);

    this.fatalDisconnectHandled = false;
    this.effectiveIntents = await this.resolveEffectiveIntents();

    // Blocage d'IP connu (détecté à la lecture des intents ou par un login précédent) :
    // inutile de créer un client et de retenter une connexion qui échouera pareil.
    const blockedMs = discordIpBlockRemainingMs();
    if (blockedMs > 0) {
      const blocked = new DiscordUnavailableError('blocked', blockedMs / 1000);
      this.lastError = blocked.message;
      throw blocked;
    }

    this.client = new Client(
      buildDiscordClientOptions(
        this.effectiveIntents,
        undefined,
        (info) => this.restStats.recordInvalidResponse(info),
        () => this.restStats.assertCallsAllowed(),
<<<<<<< Updated upstream
        this.config.autoSharding === true,
=======
        this.config.autoSharding !== false,
>>>>>>> Stashed changes
      ),
    );
    // Visible dans les journaux du bot (donc dans l'app) : pourquoi ses appels Discord sont coupés.
    this.restStats.onBreakerTrip = (reason) => this.onLog('warn', reason);
    attachRestObservers(
      this.client.rest as unknown as RestEventSource,
      this.botId,
      this.onLog,
      this.restStats,
    );

    this.onLog('debug', '[ScriptRuntime] Direct (process isolation via pod/cgroup)');
    this.onLog(
      'debug',
      `[DiscordCache] Minimal cache enabled; intents: ${this.enabledIntentNames().join(', ') || 'Guilds only'}`,
    );

    this.executor = new ScriptExecutor(this.config.scriptTimeoutMs);
    this.databaseManager = new DatabaseManager(this.config.databaseConfig);
    this.music = new MusicManager(this.client, (level, message) => this.onLog(level, message, 'script'));
    this.music.setConfig(this.config.lavalink);
    this.recorder = new VoiceRecorderManager(
      this.client,
      (level, message) => this.onLog(level, message, 'script'),
      new ConsentStore(this.variableStore, this.botId),
      defaultRecorderDeps(this.botId),
    );
    this.registry = new HandlerRegistry(
      this.client,
      this.config,
      this.botId,
      this.executor,
      this.variableStore,
      // Journaux des scripts et des handlers : leur volume suit le trafic, pas le runner.
      (level, message) => this.onLog(level, message, 'script'),
      this.databaseManager.handles,
      // État réel de la connexion (approuvé au portail ET demandé), pas le réglage de la configuration :
      // sans Message Content, les commandes sans préfixe ne peuvent pas lire les messages.
      {
        messageContentAvailable: Boolean(this.effectiveIntents['Message Content']),
        scheduler: this.scheduler,
        music: this.music,
        recorder: this.recorder,
        webSockets: this.webSockets,
      },
    );
    // Une trace par exécution traitée, envoyée au journal durable (audience support); ni le tampon local
    // ni le fichier ne la reçoivent, pour ne pas noyer les lignes utiles.
    this.registry.setTraceEmitter((trace) => {
      if (trace.statName) {
        getCommandStatsShipper()?.record({
          botId: this.botId,
          command: trace.statName,
          guildId: trace.guildId,
          locale: trace.locale,
          guildLocale: trace.guildLocale,
          ok: trace.ok,
          ms: trace.ms,
          error: trace.error,
        });
      }
      const label = trace.name ? `${trace.kind} ${trace.name}` : trace.kind;
      this.onLog(
        trace.ok ? 'info' : 'warn',
        trace.ok ? `${label} ok ${trace.ms}ms` : `${label} failed ${trace.ms}ms: ${trace.error ?? ''}`,
        'runner',
        {
          audience: 'support',
          category: 'trace',
          command: trace.name,
          guildId: trace.guildId,
          channelId: trace.channelId,
          userId: trace.userId,
          durationMs: trace.ms,
          errorCode: trace.ok ? undefined : (trace.error ?? '').slice(0, 64),
          fields: { kind: trace.kind, ok: trace.ok },
          shipOnly: true,
        },
      );
    });

    // Mesure par exécution (option perf): ligne « perf {json} » dans le tampon local (cachée de /logs par
    // défaut) et envoyée au journal durable en audience internal, jamais montrée à l'utilisateur.
    this.registry.setPerfEmitter((line, perf) => {
      this.onLog('info', line, 'runner', {
        audience: 'internal',
        category: 'perf',
        command: perf.name,
        durationMs: perf.ms,
        fields: perf.fields,
      });
    });

    this.mountGatewayLifecycleHandlers();

    this.client.once(Events.ClientReady, (client) => {
      applyPresence(client, this.config, this.presenceEvaluator());
      this.guildCount = client.guilds.cache.size;
      this.onLog(
        'info',
        `Discord client ready as ${client.user?.tag ?? client.user?.username ?? 'unknown'} (${this.guildCount} server(s))`,
      );
      // Les commandes sont publiées par le Manager (bot Cloud) ou l'application (bot local), jamais ici.
      this.onLog('debug', 'Slash commands are published by the Manager or the app; this runner only executes them.');
    });

    this.client.on('error', (error: Error) => {
      this.lastError = error.message;
      this.onLog('error', `Discord client error: ${error.message}`);
      if (isDiscordTokenUnauthorized(error) || isDiscordGatewayFatalClose(null, error.message)) {
        void this.handleFatalDisconnect(error.message);
      }
    });

    this.registry.mount();
    try {
      await this.client.login(this.config.token);
    } catch (error) {
      // 429 au login : erreur typée (le RateLimitError de discord.js a un message vide).
      const unavailable = asDiscordUnavailable(error);
      if (unavailable) {
        this.lastError = unavailable.message;
        await this.stop();
        throw unavailable;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      if (isDiscordTokenUnauthorized(error) || isDiscordGatewayFatalClose(null, message)) {
        await this.stop();
        this.onFatalDisconnect?.(message);
      }
      throw error;
    }
    this.startedAt = new Date().toISOString();
    this.lastError = null;
    this.guildCount = this.client.guilds.cache.size;
    this.webSockets.updateSources(parseWebSocketSources(this.config.webSocketSources));
    if (!this.webSockets.isStarted) this.webSockets.startPermanent();
  }

  async reload(config: JsBotConfig): Promise<void> {
    const previousCommands = this.config.commands ?? [];
    config.scopedVariableDefinitions = mergeScopedVariableDefinitions(
      config.scopedVariableDefinitions,
      this.config.scopedVariableDefinitions,
    );
    // Les intents se résolvent sur la NOUVELLE configuration : avec l'ancienne,
    // la comparaison portait sur elle-même et un changement n'était jamais vu.
    const nextEffective = await this.resolveEffectiveIntents(config);
    const intentsChanged = !intentsMapsEqual(this.effectiveIntents, nextEffective);
    const tokenChanged = this.config.token.trim() !== config.token.trim();
    const dbConfigChanged =
      JSON.stringify(this.config.databaseConfig) !== JSON.stringify(config.databaseConfig);

    if (dbConfigChanged) {
      await this.databaseManager?.dispose();
      this.databaseManager = new DatabaseManager(config.databaseConfig);
    }

    this.config = config;
    this.music?.setConfig(config.lavalink);

    // Pendant un blocage d'IP, une reconnexion ne peut pas aboutir et start() détruirait d'abord
    // le client sain : seul un changement de jeton force le passage par start(). Pour les intents,
    // on garde le client et les intents actuels ; la reconnexion se refera au prochain reload
    // (this.effectiveIntents reste différent des intents attendus).
    const blockedMs = discordIpBlockRemainingMs();
    if (tokenChanged || (intentsChanged && blockedMs === 0)) {
      this.onLog('info', 'Intents or token changed — reconnecting Discord client...');
      // Le client est recréé, pas les tâches planifiées : leurs échéances et leur `runOnStart` déjà joué restent.
      this.reconnecting = true;
      try {
        await this.start();
      } catch (error) {
        // start() a déjà détruit le client et le registre (teardown) : les tâches gardées pour la reconnexion
        // ne doivent pas rester armées sans eux. Le superviseur passe le bot en erreur sans appeler stop().
        this.scheduler.stop();
        await this.webSockets.stop();
        throw error;
      } finally {
        this.reconnecting = false;
      }
      return;
    }
    if (intentsChanged) {
      this.onLog(
        'warn',
        `Intents changed but the reconnection is deferred: Discord is blocking requests from this network (retry after ${Math.ceil(blockedMs / 1000)}s)`,
      );
    }

    if (!this.client || !this.registry) {
      return;
    }

    this.registry.updateConfig(config, this.databaseManager?.handles);
    this.webSockets.updateSources(parseWebSocketSources(config.webSocketSources));
    applyPresence(this.client, config, this.presenceEvaluator());
    await this.propagateRemovals(previousCommands, config.commands ?? [], config.token);
  }

  /** Seule la suppression basique est propagée chez Discord : jamais de création ni de modification. */
  private async propagateRemovals(
    before: CommandHandler[],
    after: CommandHandler[],
    token: string,
  ): Promise<void> {
    if (!this.client) return;
    try {
      const removed = await removeStaleSlashCommands(this.client, before, after, discordRest(token));
      if (removed.length > 0) {
        this.onLog('info', `Slash commands removed from Discord: ${removed.join(', ')}.`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.onLog('error', `Failed to remove slash commands from Discord: ${message}`);
    }
  }

  async upsertCommand(command: CommandHandler): Promise<void> {
    const nextCommands = (this.config.commands ?? []).filter((c) => c.id !== command.id);
    nextCommands.push(command);
    const previousCommands = this.config.commands ?? [];
    this.config = { ...this.config, commands: nextCommands };

    if (!this.registry) {
      return;
    }

    this.registry.upsertCommand(command);

    // Un renommage retire l'ancien nom chez Discord ; le nouveau est publié par le Manager.
    void this.propagateRemovals(previousCommands, nextCommands, this.config.token);
  }

  async deleteCommand(commandId: string): Promise<void> {
    const previousCommands = this.config.commands ?? [];
    const nextCommands = previousCommands.filter((c) => c.id !== commandId);
    this.config = { ...this.config, commands: nextCommands };

    if (!this.registry) {
      return;
    }

    this.registry.deleteCommand(commandId);

    void this.propagateRemovals(previousCommands, nextCommands, this.config.token);
  }

  /** Écriture d'une variable par l'API du runner (hors scripts) : voir `HandlerRegistry.notifyVariableWrite`. */
  notifyVariableWrite(storageKey: string): void {
    this.registry?.notifyVariableWrite(storageKey);
  }

  async triggerWebhook(
    pathKey: string,
    payload: unknown,
    headers: Record<string, string>,
    meta?: WebhookRequestMeta,
  ): Promise<boolean> {
    if (!this.registry) {
      return false;
    }
    return this.registry.triggerWebhook(pathKey, payload, headers, meta);
  }

  async triggerEntitlementEvent(eventName: string, row: EntitlementLike): Promise<number> {
    return this.registry ? this.registry.triggerEntitlementEvent(eventName, row) : 0;
  }

  async triggerAutomationAlert(values: Record<string, string>): Promise<number> {
    return this.registry ? this.registry.triggerAutomationAlert(values) : 0;
  }

  async triggerCommandEvent(eventName: CommandEventName, payload: CommandEventPayload): Promise<number> {
    return this.registry ? this.registry.triggerCommandEvent(eventName, payload) : 0;
  }

  async stop(): Promise<void> {
    await this.teardown(false);
  }

  /** Démontage du client et du registre ; `keepScheduler` garde les tâches planifiées (reconnexion seulement). */
  private async teardown(keepScheduler: boolean): Promise<void> {
    this.registry?.clear();
    this.registry = null;
    if (!keepScheduler) {
      this.scheduler.stop();
      await this.webSockets.stop();
    }
    this.executor?.dispose();
    this.executor = null;
    await this.music?.dispose();
    this.music = null;
    await this.recorder?.dispose();
    this.recorder = null;
    await this.databaseManager?.dispose();
    this.databaseManager = null;

    if (this.client) {
      stopPresenceRotation(this.client);
      await this.client.destroy();
      this.client = null;
    }

    this.startedAt = null;
    this.guildCount = 0;
  }

  getStatus(): {
    state: 'running' | 'stopped';
    startedAt: string | null;
    lastError: string | null;
    guildCount: number;
  } {
    const running = this.client !== null && this.client.isReady();
    if (running && this.client) {
      this.guildCount = this.client.guilds.cache.size;
    }
    return {
      state: running ? 'running' : 'stopped',
      startedAt: this.startedAt,
      lastError: this.lastError,
      guildCount: this.guildCount,
    };
  }
}

/**
 * One log line per registration, saying WHAT happened.
 *
 * "No commands in Discord" is otherwise diagnosed by hand in the bot log: a bot
 * whose configuration carries no command reports "already up to date (0
 * unchanged)", which is not the same thing as a registration failure — and the
 * old version logged nothing at all on success.
 */

/** Totaux de tous les serveurs du bot, exposés aux statuts dynamiques sous le nom `guild`. */
export function presenceGuildTotals(client: Client): { memberCount: number; count: number } {
  let memberCount = 0;
  for (const guild of client.guilds.cache.values()) {
    memberCount += guild.memberCount ?? 0;
  }
  return { memberCount, count: client.guilds.cache.size };
}
