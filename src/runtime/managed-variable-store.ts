import { InfrastructureError } from './infrastructure-error.js';
import { perfManagerCall } from './perf.js';
import { splitManagedContextId } from './scoped-context-parts.js';
import type {
  ScopedIndexQueryOptions,
  ScopedIndexQueryResult,
  VariableDatabase,
} from './variable-database.js';

export interface ManagedStoreResilience {
  /** Nouvelles tentatives après un échec transitoire (donc 1 + maxRetries essais). */
  maxRetries: number;
  /** Délai avant la première nouvelle tentative, doublé à chaque essai. */
  retryBaseDelayMs: number;
  requestTimeoutMs: number;
  /** Échecs consécutifs (après nouvelles tentatives) qui ouvrent le disjoncteur. */
  breakerThreshold: number;
  breakerCooldownMs: number;
  maxQueuedWrites: number;
  maxCacheEntries: number;
  drainBaseDelayMs: number;
  maxDrainDelayMs: number;
  /** Rafraîchissement des variables globales préchargées. */
  warmRefreshIntervalMs: number;
  /** Taille maximale (octets) de la liste des globales gardée en cache. */
  maxWarmBytes: number;
  /**
   * Écritures répétées d'une même clé : la première part tout de suite (l'erreur éventuelle remonte au
   * script), les suivantes dans cette fenêtre sont fusionnées en une seule, la dernière valeur gagnant.
   * 0 = désactivé.
   */
  writeCoalesceMs: number;
  /** Durée pendant laquelle une lecture unitaire (`get`) est servie sans rappeler le Manager. 0 = désactivé. */
  readCacheMs: number;
}

const DEFAULT_RESILIENCE: ManagedStoreResilience = {
  maxRetries: 2,
  retryBaseDelayMs: 250,
  requestTimeoutMs: 8000,
  breakerThreshold: 5,
  breakerCooldownMs: 15000,
  maxQueuedWrites: 1000,
  maxCacheEntries: 2000,
  drainBaseDelayMs: 2000,
  maxDrainDelayMs: 60000,
  warmRefreshIntervalMs: 120000,
  maxWarmBytes: 5 * 1024 * 1024,
  writeCoalesceMs: 1000,
  readCacheMs: 3000,
};

interface ManagedVariableStoreOptions {
  baseUrl: string;
  token: string;
  resilience?: Partial<ManagedStoreResilience>;
  log?: (message: string) => void;
}

interface QueuedWrite {
  botId: string;
  suffix: string;
  body: Record<string, unknown>;
}

class InfraFailure extends Error {
  constructor(
    readonly detail: string,
    readonly requestNotSent = false,
  ) {
    super(detail);
  }
}

/** Écritures sans danger en cas de rejeu. */
const IDEMPOTENT_WRITES = new Set([
  '/global/set',
  '/global/remove',
  '/scoped/set',
  '/scoped/remove',
  '/scoped/delete-by-key',
  '/all/delete',
]);

/** Écritures gardées en file d'attente quand le Manager est absent. */
const QUEUEABLE_WRITES = new Set(['/global/set', '/global/remove', '/scoped/set', '/scoped/remove']);

function isInfraStatus(code: number): boolean {
  return code >= 500 || code === 408 || code === 429 || code === 401 || code === 403;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Variables servies par l'API du Manager (Postgres reste la source de vérité).
 *
 * Quand le Manager ne répond pas, le magasin se dégrade au lieu de casser le bot : nouvelles tentatives
 * avec délai croissant, disjoncteur (plus d'appels pendant un moment), lectures servies depuis la
 * dernière valeur connue, écritures simples mises en file d'attente et rejouées dans l'ordre au retour.
 * Ce qui ne peut pas être servi lève une `InfrastructureError` : message montrable, détail dans les logs.
 */
export class ManagedVariableStore implements VariableDatabase {
  private readonly baseUrl: string;
  readonly #token: string;
  private readonly cfg: ManagedStoreResilience;
  private readonly log: (message: string) => void;
  private readonly cache = new Map<string, string>();
  private readonly queue: QueuedWrite[] = [];
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  private draining = false;
  private drainAttempts = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly warmBots = new Set<string>();
  /** url -> instant où la réponse a été reçue : sert les lectures unitaires récentes sans appel. */
  private readonly freshAt = new Map<string, number>();
  /** Dernier envoi d'une écriture par clé, et écriture en attente d'être fusionnée. */
  private readonly lastSent = new Map<string, number>();
  private readonly coalesced = new Map<
    string,
    { botId: string; suffix: string; body: Record<string, unknown>; timer: ReturnType<typeof setTimeout> }
  >();
  private warmTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Appelé une fois quand le Manager répond `bot_not_synced` plusieurs fois de suite pour un bot :
   * ce nœud n'en a plus la charge, le runner doit s'arrêter au lieu d'interroger le Manager à l'infini.
   */
  static onBotRevoked: ((botId: string) => void) | null = null;
  private static readonly REVOKE_THRESHOLD = 3;
  private static readonly REJECT_TTL_MS = 5 * 60_000;
  private readonly notSyncedStreak = new Map<string, number>();
  private readonly revokedBots = new Set<string>();
  /** Écritures refusées en 4xx (valeur trop grosse...) : même écriture, même refus, sans nouvel appel. */
  private readonly rejected = new Map<string, { until: number; message: string }>();

  private throwIfRevoked(botId: string): void {
    if (this.revokedBots.has(botId)) {
      throw new Error(`[ManagedVariableStore] Bot ${botId} is no longer assigned to this runner.`);
    }
  }

  private trackAssignment(botId: string, status: number, text: string): void {
    if (status === 404 && text.includes('bot_not_synced')) {
      const streak = (this.notSyncedStreak.get(botId) ?? 0) + 1;
      this.notSyncedStreak.set(botId, streak);
      if (streak >= ManagedVariableStore.REVOKE_THRESHOLD && !this.revokedBots.has(botId)) {
        this.revokedBots.add(botId);
        this.warmBots.delete(botId);
        this.log(`[ManagedVariableStore] Bot ${botId} is not assigned to this runner (bot_not_synced x${streak}): stopping it.`);
        try {
          ManagedVariableStore.onBotRevoked?.(botId);
        } catch {
          // ignoré
        }
      }
    } else if (status < 400) {
      this.notSyncedStreak.delete(botId);
    }
  }

  constructor(options: ManagedVariableStoreOptions) {
    const trimmed = options.baseUrl.trim();
    this.baseUrl = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
    this.#token = options.token.trim();
    this.cfg = { ...DEFAULT_RESILIENCE, ...options.resilience };
    this.log = options.log ?? ((message) => console.warn(message));
  }

  dispose(): void {
    this.disposed = true;
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    if (this.warmTimer) clearInterval(this.warmTimer);
    this.warmTimer = null;
    void this.flushCoalesced().catch(() => undefined);
  }

  /**
   * Précharge les variables globales du bot dans le cache local puis les rafraîchit régulièrement :
   * une panne du Manager peut alors toujours les servir, même non lues auparavant. Sans effet si déjà fait.
   */
  async warmUp(botId: string): Promise<void> {
    if (this.disposed) return;
    const first = !this.warmBots.has(botId);
    this.warmBots.add(botId);
    if (!this.warmTimer) {
      this.warmTimer = setInterval(() => {
        for (const id of this.warmBots) void this.refreshGlobals(id);
      }, this.cfg.warmRefreshIntervalMs);
      (this.warmTimer as { unref?: () => void }).unref?.();
    }
    if (first) await this.refreshGlobals(botId);
  }

  private async refreshGlobals(botId: string): Promise<void> {
    if (this.breakerOpen || this.disposed) return;
    try {
      await this.get(botId, '/global/list', {});
    } catch {
      // Manager indisponible : le cache précédent reste en place.
    }
  }

  /** Écritures en attente de rejeu (tests, diagnostic). */
  get pendingWrites(): number {
    return this.queue.length;
  }

  get breakerOpen(): boolean {
    return Date.now() < this.breakerOpenUntil;
  }

  /** Libellé statique d'une route pour la mesure : `/scoped/list` devient `scoped/list`. */
  private static perfRoute(suffix: string): string {
    return suffix.startsWith('/') ? suffix.slice(1) : suffix;
  }

  private recordSuccess(): void {
    if (this.breakerOpenUntil !== 0) {
      this.log('[ManagedVariableStore] Manager reachable again, breaker closed.');
    }
    this.consecutiveFailures = 0;
    this.breakerOpenUntil = 0;
  }

  private recordFailure(detail: string): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.cfg.breakerThreshold) {
      const wasOpen = this.breakerOpen;
      this.breakerOpenUntil = Date.now() + this.cfg.breakerCooldownMs;
      if (!wasOpen) {
        this.log(
          `[ManagedVariableStore] Manager unavailable (${detail}), breaker open for ${Math.round(
            this.cfg.breakerCooldownMs / 1000,
          )}s: serving cached values, queueing writes.`,
        );
      }
    }
  }

  /** Un essai HTTP : lève InfraFailure pour une panne d'infrastructure. */
  private async attempt(suffix: string, send: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    let response: Response;
    try {
      response = await perfManagerCall(ManagedVariableStore.perfRoute(suffix), () =>
        send(AbortSignal.timeout(this.cfg.requestTimeoutMs)),
      );
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new InfraFailure(`timeout (${suffix})`);
      }
      throw new InfraFailure(String(error instanceof Error ? error.message : error), true);
    }
    if (isInfraStatus(response.status)) {
      throw new InfraFailure(`HTTP ${response.status} (${suffix})`);
    }
    return response;
  }

  private async withRetries(
    suffix: string,
    retry: boolean,
    send: (signal: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    const retries = retry ? this.cfg.maxRetries : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.attempt(suffix, send);
        this.recordSuccess();
        return response;
      } catch (error) {
        if (!(error instanceof InfraFailure)) throw error;
        if (attempt >= retries || this.disposed) {
          this.recordFailure(error.detail);
          throw error;
        }
        await sleep(this.cfg.retryBaseDelayMs * 2 ** attempt);
      }
    }
  }

  private url(botId: string, suffix: string): string {
    return `${this.baseUrl}/bots/${encodeURIComponent(botId)}/variables${suffix}`;
  }

  private static readonly COALESCIBLE = new Set(['/global/set', '/scoped/set']);

  private coalesceKey(botId: string, suffix: string, body: Record<string, unknown>): string {
    return [botId, suffix, body.scope, body.scope_id, body.scope_aux_id, body.key].map((v) => String(v ?? '')).join('\u001f');
  }

  private async post(botId: string, suffix: string, body: Record<string, unknown>): Promise<unknown> {
    const windowMs = this.cfg.writeCoalesceMs;
    if (windowMs <= 0 || this.disposed) return this.postNow(botId, suffix, body);
    if (!ManagedVariableStore.COALESCIBLE.has(suffix)) {
      // Toute autre écriture passe après celles du bot qui attendent : l'ordre est conservé.
      await this.flushCoalesced(botId);
      return this.postNow(botId, suffix, body);
    }
    const key = this.coalesceKey(botId, suffix, body);
    const pending = this.coalesced.get(key);
    const last = this.lastSent.get(key) ?? 0;
    const elapsed = Date.now() - last;
    if (pending) {
      pending.body = body;
      return null;
    }
    if (elapsed >= windowMs || this.breakerOpen || this.queue.length > 0) {
      this.lastSent.set(key, Date.now());
      return this.postNow(botId, suffix, body);
    }
    const timer = setTimeout(() => void this.flushOne(key), windowMs - elapsed);
    (timer as { unref?: () => void }).unref?.();
    this.coalesced.set(key, { botId, suffix, body, timer });
    return null;
  }

  private async flushOne(key: string): Promise<void> {
    const entry = this.coalesced.get(key);
    if (!entry) return;
    this.coalesced.delete(key);
    clearTimeout(entry.timer);
    this.lastSent.set(key, Date.now());
    try {
      await this.postNow(entry.botId, entry.suffix, entry.body);
    } catch (error) {
      this.log(
        `[ManagedVariableStore] Coalesced write failed (${entry.suffix}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (this.lastSent.size > 5000) this.lastSent.clear();
  }

  /** Envoie tout de suite les écritures fusionnées (d'un bot, ou de tous). */
  private async flushCoalesced(botId?: string): Promise<void> {
    const keys = [...this.coalesced.entries()].filter(([, e]) => botId === undefined || e.botId === botId).map(([k]) => k);
    for (const key of keys) await this.flushOne(key);
  }

  private markFresh(suffix: string, url: string): void {
    if (this.cfg.readCacheMs <= 0) return;
    if (suffix !== '/global/get' && suffix !== '/scoped/get') return;
    this.freshAt.delete(url);
    this.freshAt.set(url, Date.now());
    while (this.freshAt.size > this.cfg.maxCacheEntries) {
      const oldest = this.freshAt.keys().next().value;
      if (oldest === undefined) break;
      this.freshAt.delete(oldest);
    }
  }

  /** Une écriture de ce runner rend caduque la lecture récente qu'elle touche (ou toutes celles du bot). */
  private invalidateFresh(botId: string, suffix: string, body: Record<string, unknown>): void {
    if (this.freshAt.size === 0) return;
    if (suffix === '/global/set' || suffix === '/global/remove') {
      const params = new URLSearchParams({ key: String(body.key ?? '') });
      this.freshAt.delete(`${this.url(botId, '/global/get')}?${params.toString()}`);
      return;
    }
    if ((suffix === '/scoped/set' || suffix === '/scoped/remove') && body.key != null) {
      const params = new URLSearchParams();
      for (const name of ['scope', 'scope_id', 'scope_aux_id', 'key']) {
        const value = body[name];
        if (value != null && String(value).length > 0) params.set(name, String(value));
      }
      this.freshAt.delete(`${this.url(botId, '/scoped/get')}?${params.toString()}`);
      return;
    }
    const prefix = this.url(botId, '');
    for (const url of [...this.freshAt.keys()]) {
      if (url.startsWith(prefix)) this.freshAt.delete(url);
    }
  }

  private async postNow(botId: string, suffix: string, body: Record<string, unknown>): Promise<unknown> {
    this.throwIfRevoked(botId);
    const rejectKey = `${this.coalesceKey(botId, suffix, body)}\u001f${JSON.stringify(body.value ?? null)}`;
    const known = this.rejected.get(rejectKey);
    if (known) {
      if (Date.now() < known.until) throw new Error(known.message);
      this.rejected.delete(rejectKey);
    }
    this.invalidateFresh(botId, suffix, body);
    const queueable = QUEUEABLE_WRITES.has(suffix);
    // Garder l'ordre des écritures : on rejoue d'abord ce qui attend.
    if (this.queue.length > 0 && !this.breakerOpen) {
      await this.drain();
    }
    if (this.queue.length > 0 || this.breakerOpen) {
      if (queueable) {
        this.enqueue(botId, suffix, body);
        return null;
      }
      throw new InfrastructureError(`Manager unavailable (breaker open, ${suffix})`);
    }

    let response: Response;
    try {
      response = await this.withRetries(suffix, IDEMPOTENT_WRITES.has(suffix), (signal) =>
        fetch(this.url(botId, suffix), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.#token}` },
          body: JSON.stringify(body),
          signal,
        }),
      );
    } catch (error) {
      if (!(error instanceof InfraFailure)) throw error;
      // Une requête a pu être traitée malgré l'échec : on ne rejoue que le sans-danger.
      if (queueable && (IDEMPOTENT_WRITES.has(suffix) || error.requestNotSent)) {
        this.enqueue(botId, suffix, body);
        return null;
      }
      throw new InfrastructureError(error.detail);
    }
    if (response.status >= 400) {
      const text = await response.text();
      this.trackAssignment(botId, response.status, text);
      const message =
        response.status === 413
          ? `Variable "${String(body.key ?? '')}" refused: the value is too large (limit reached, nothing was saved).`
          : `[ManagedVariableStore] API error (${suffix}): ${response.status} - ${text}`;
      if (response.status < 500) {
        if (this.rejected.size > 500) this.rejected.clear();
        this.rejected.set(rejectKey, { until: Date.now() + ManagedVariableStore.REJECT_TTL_MS, message });
      }
      throw new Error(message);
    }
    this.trackAssignment(botId, response.status, '');
    this.patchCacheAfterWrite(botId, suffix, body);
    if (response.status === 204) {
      return null;
    }
    const text = await response.text();
    return text.length > 0 ? JSON.parse(text) : null;
  }

  private async get(
    botId: string,
    suffix: string,
    query: Record<string, string | undefined>,
  ): Promise<unknown> {
    this.throwIfRevoked(botId);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value != null && value.length > 0) {
        params.set(key, value);
      }
    }
    const queryString = params.toString();
    const url = `${this.url(botId, suffix)}${queryString ? `?${queryString}` : ''}`;

    // Une écriture fusionnée en attente se lit directement ; pour une liste, on l'envoie d'abord.
    if (this.coalesced.size > 0) {
      if (suffix === '/global/get' || suffix === '/scoped/get') {
        const pending = this.coalesced.get(
          this.coalesceKey(botId, suffix === '/global/get' ? '/global/set' : '/scoped/set', { ...query }),
        );
        if (pending) return { value: pending.body.value };
      } else {
        await this.flushCoalesced(botId);
      }
    }
    // Lecture unitaire récente : pas de nouvel appel (les écritures de ce runner invalident l'entrée).
    if (this.cfg.readCacheMs > 0 && (suffix === '/global/get' || suffix === '/scoped/get')) {
      const at = this.freshAt.get(url);
      const body = this.cache.get(url);
      if (at !== undefined && body !== undefined && Date.now() - at < this.cfg.readCacheMs) {
        return JSON.parse(body);
      }
    }

    if (this.queue.length > 0 && !this.breakerOpen) {
      await this.drain();
    }
    if (this.breakerOpen) {
      return this.degradedGet(botId, suffix, query, url, 'breaker open');
    }

    let response: Response;
    try {
      response = await this.withRetries(suffix, true, (signal) =>
        fetch(url, {
          headers: { Authorization: `Bearer ${this.#token}`, 'Cache-Control': 'no-cache' },
          signal,
        }),
      );
    } catch (error) {
      if (!(error instanceof InfraFailure)) throw error;
      return this.degradedGet(botId, suffix, query, url, error.detail);
    }
    if (response.status === 404) {
      const notFoundText = await response.text();
      this.trackAssignment(botId, 404, notFoundText);
      if (this.revokedBots.has(botId)) {
        throw new Error(`[ManagedVariableStore] Bot ${botId} is no longer assigned to this runner.`);
      }
      this.remember(url, 'null');
      this.markFresh(suffix, url);
      return null;
    }
    if (response.status >= 400) {
      const text = await response.text();
      throw new Error(`[ManagedVariableStore] API error (${suffix}): ${response.status} - ${text}`);
    }
    this.trackAssignment(botId, response.status, '');
    const text = await response.text();
    if (text.length === 0) return null;
    if (suffix !== '/global/list' || text.length <= this.cfg.maxWarmBytes) {
      this.remember(url, text);
      this.markFresh(suffix, url);
    }
    return JSON.parse(text);
  }

  private globalListUrl(botId: string): string {
    return this.url(botId, '/global/list');
  }

  /** Garde le cache cohérent avec ce que le Manager vient d'accepter. */
  private patchCacheAfterWrite(botId: string, suffix: string, body: Record<string, unknown>): void {
    if (suffix !== '/global/set' && suffix !== '/global/remove') return;
    if (body.key == null) return;
    const key = String(body.key);
    this.cache.delete(`${this.url(botId, '/global/get')}?${new URLSearchParams({ key }).toString()}`);
    const listUrl = this.globalListUrl(botId);
    const raw = this.cache.get(listUrl);
    if (raw === undefined) return;
    const map: Record<string, unknown> = {};
    const cached = JSON.parse(raw);
    if (Array.isArray(cached)) {
      for (const item of cached) {
        if (item && typeof item === 'object' && 'key' in item) {
          const record = item as { key: unknown; value: unknown };
          map[String(record.key)] = record.value;
        }
      }
    } else if (cached && typeof cached === 'object') {
      Object.assign(map, cached);
    }
    if (suffix === '/global/set') map[key] = body.value;
    else delete map[key];
    this.cache.set(listUrl, JSON.stringify(map));
  }

  private remember(key: string, body: string): void {
    this.cache.delete(key);
    this.cache.set(key, body);
    while (this.cache.size > this.cfg.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /** Dernière valeur connue, écritures en attente par-dessus ; sinon panne d'infrastructure. */
  private degradedGet(
    botId: string,
    suffix: string,
    query: Record<string, string | undefined>,
    url: string,
    detail: string,
  ): unknown {
    let cachedBody = this.cache.get(url);
    let fromList = false;
    // Une globale jamais lue seule se retrouve dans la liste préchargée.
    if (cachedBody === undefined && suffix === '/global/get') {
      cachedBody = this.cache.get(this.globalListUrl(botId));
      fromList = cachedBody !== undefined;
    }
    let cached: unknown = cachedBody === undefined ? undefined : JSON.parse(cachedBody);
    if (fromList) {
      let found: unknown = null;
      if (Array.isArray(cached)) {
        for (const item of cached) {
          if (item && typeof item === 'object' && String((item as { key?: unknown }).key) === query.key) {
            found = (item as { value: unknown }).value;
          }
        }
      } else if (cached && typeof cached === 'object') {
        found = (cached as Record<string, unknown>)[query.key ?? ''] ?? null;
      }
      cached = { value: found };
    }
    const overlay = this.overlayPending(botId, suffix, query, cached, cachedBody !== undefined);
    if (overlay.found) return overlay.value;
    throw new InfrastructureError(`Manager unavailable, no cached value (${suffix}): ${detail}`);
  }

  private overlayPending(
    botId: string,
    suffix: string,
    query: Record<string, string | undefined>,
    cached: unknown,
    hasCache: boolean,
  ): { found: boolean; value: unknown } {
    const isGet = suffix === '/global/get' || suffix === '/scoped/get';
    const isList = suffix === '/global/list' || suffix === '/scoped/list';
    if (!isGet && !isList) return { found: hasCache, value: cached };
    const scoped = suffix.startsWith('/scoped');
    const setSuffix = scoped ? '/scoped/set' : '/global/set';
    const removeSuffix = scoped ? '/scoped/remove' : '/global/remove';

    const writes = this.queue.filter(
      (w) =>
        w.botId === botId &&
        (w.suffix === setSuffix || w.suffix === removeSuffix) &&
        (!scoped ||
          (w.body.scope === query.scope &&
            w.body.scope_id === query.scope_id &&
            String(w.body.scope_aux_id ?? '') === String(query.scope_aux_id ?? ''))),
    );

    if (isGet) {
      let found = hasCache;
      let value: unknown =
        cached && typeof cached === 'object' && 'value' in (cached as object)
          ? (cached as { value: unknown }).value
          : cached;
      for (const w of writes) {
        if (w.body.key !== query.key) continue;
        found = true;
        value = w.suffix === setSuffix ? w.body.value : null;
      }
      return { found, value };
    }

    if (!hasCache) return { found: false, value: undefined };
    const map: Record<string, unknown> = {};
    if (Array.isArray(cached)) {
      for (const item of cached) {
        if (item && typeof item === 'object' && 'key' in item) {
          const record = item as { key: unknown; value: unknown };
          map[String(record.key)] = record.value;
        }
      }
    } else if (cached && typeof cached === 'object') {
      Object.assign(map, cached);
    }
    for (const w of writes) {
      const key = w.body.key == null ? null : String(w.body.key);
      if (key === null) continue;
      if (w.suffix === setSuffix) map[key] = w.body.value;
      else delete map[key];
    }
    return { found: true, value: map };
  }

  private enqueue(botId: string, suffix: string, body: Record<string, unknown>): void {
    this.queue.push({ botId, suffix, body });
    if (this.queue.length > this.cfg.maxQueuedWrites) {
      this.queue.shift();
      this.log(
        `[ManagedVariableStore] Write queue full (${this.cfg.maxQueuedWrites}), dropped the oldest pending write.`,
      );
    }
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.disposed || this.queue.length === 0 || this.drainTimer) return;
    const delay = Math.min(this.cfg.drainBaseDelayMs * 2 ** Math.min(this.drainAttempts, 5), this.cfg.maxDrainDelayMs);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      void this.drain();
    }, delay);
    // Ne retient pas le processus à l'arrêt.
    (this.drainTimer as { unref?: () => void }).unref?.();
  }

  /** Rejoue les écritures en attente, dans l'ordre, jusqu'à la première panne. */
  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && !this.disposed) {
        const write = this.queue[0]!;
        try {
          const response = await this.attempt(write.suffix, (signal) =>
            fetch(this.url(write.botId, write.suffix), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.#token}` },
              body: JSON.stringify(write.body),
              signal,
            }),
          );
          this.recordSuccess();
          this.queue.shift();
          this.patchCacheAfterWrite(write.botId, write.suffix, write.body);
          if (response.status >= 400) {
            this.log(
              `[ManagedVariableStore] Dropped queued write ${write.suffix}: ${response.status} - ${await response.text()}`,
            );
          }
        } catch (error) {
          if (!(error instanceof InfraFailure)) throw error;
          this.recordFailure(error.detail);
          this.drainAttempts++;
          return;
        }
      }
      if (this.queue.length === 0 && this.drainAttempts > 0) {
        this.log('[ManagedVariableStore] Queued writes replayed.');
      }
      this.drainAttempts = 0;
    } finally {
      this.draining = false;
      this.scheduleDrain();
    }
  }

  async getGlobalVariables(botId: string): Promise<Record<string, unknown>> {
    const response = await this.get(botId, '/global/list', {});
    if (Array.isArray(response)) {
      const result: Record<string, unknown> = {};
      for (const item of response) {
        if (item && typeof item === 'object' && 'key' in item) {
          const record = item as { key: unknown; value: unknown };
          result[String(record.key)] = record.value;
        }
      }
      return result;
    }
    if (response && typeof response === 'object') {
      return { ...(response as Record<string, unknown>) };
    }
    return {};
  }

  async getGlobalVariable(botId: string, key: string): Promise<unknown> {
    const response = await this.get(botId, '/global/get', { key });
    if (response && typeof response === 'object' && 'value' in response) {
      return (response as { value: unknown }).value;
    }
    return response;
  }

  async setGlobalVariable(botId: string, key: string, value: unknown): Promise<void> {
    await this.post(botId, '/global/set', { key, value });
  }

  async removeGlobalVariable(botId: string, key: string): Promise<void> {
    await this.post(botId, '/global/remove', { key });
  }

  async renameGlobalVariable(botId: string, oldKey: string, newKey: string): Promise<void> {
    await this.post(botId, '/global/rename', { oldKey, newKey });
  }

  async getScopedVariables(
    botId: string,
    scope: string,
    contextId: string,
  ): Promise<Record<string, unknown>> {
    const { scopeId, scopeAuxId } = splitManagedContextId(scope, contextId);
    const response = await this.get(botId, '/scoped/list', {
      scope,
      scope_id: scopeId,
      scope_aux_id: scopeAuxId,
    });
    if (Array.isArray(response)) {
      const result: Record<string, unknown> = {};
      for (const item of response) {
        if (item && typeof item === 'object' && 'key' in item) {
          const record = item as { key: unknown; value: unknown };
          result[String(record.key)] = record.value;
        }
      }
      return result;
    }
    if (response && typeof response === 'object') {
      return { ...(response as Record<string, unknown>) };
    }
    return {};
  }

  async getScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
  ): Promise<unknown> {
    const { scopeId, scopeAuxId } = splitManagedContextId(scope, contextId);
    const response = await this.get(botId, '/scoped/get', {
      scope,
      scope_id: scopeId,
      scope_aux_id: scopeAuxId,
      key,
    });
    if (response && typeof response === 'object' && 'value' in response) {
      return (response as { value: unknown }).value;
    }
    return response;
  }

  async setScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
    value: unknown,
  ): Promise<void> {
    const { scopeId, scopeAuxId } = splitManagedContextId(scope, contextId);
    await this.post(botId, '/scoped/set', {
      scope,
      scope_id: scopeId,
      scope_aux_id: scopeAuxId,
      key,
      value,
    });
  }

  async removeScopedVariable(
    botId: string,
    scope: string,
    contextId: string,
    key: string,
  ): Promise<void> {
    const { scopeId, scopeAuxId } = splitManagedContextId(scope, contextId);
    await this.post(botId, '/scoped/remove', {
      scope,
      scope_id: scopeId,
      scope_aux_id: scopeAuxId,
      key,
    });
  }

  async listContextIds(
    botId: string,
    scope: string,
    searchKey: string,
  ): Promise<string[]> {
    const response = await this.get(botId, '/scoped/list-contexts', {
      scope,
      search_key: searchKey.trim() || undefined,
    });
    return Array.isArray(response) ? response.map((entry) => String(entry)) : [];
  }

  async removeAllScopedValuesForKey(botId: string, scope: string, key: string): Promise<void> {
    await this.post(botId, '/scoped/delete-by-key', { scope, key });
  }

  async deleteAllForBot(botId: string): Promise<void> {
    await this.post(botId, '/all/delete', {});
  }

  async queryScopedVariableIndex(
    botId: string,
    scope: string,
    key: string,
    options: ScopedIndexQueryOptions = {},
  ): Promise<ScopedIndexQueryResult> {
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 25;
    const descending = options.descending !== false;
    const response = await this.get(botId, '/scoped/query-index', {
      scope,
      key,
      offset: String(offset),
      limit: String(limit),
      descending: String(descending),
    });
    if (!response || typeof response !== 'object') {
      return { items: [], count: 0, total: 0 };
    }
    const record = response as {
      items?: Array<{ contextId?: string; key?: string; value?: unknown }>;
      count?: number;
      total?: number;
    };
    const items = Array.isArray(record.items)
      ? record.items.map((item) => ({
          contextId: String(item.contextId ?? ''),
          key: String(item.key ?? key),
          value: item.value,
        }))
      : [];
    return {
      items,
      count: typeof record.count === 'number' ? record.count : items.length,
      total: typeof record.total === 'number' ? record.total : items.length,
    };
  }
}
