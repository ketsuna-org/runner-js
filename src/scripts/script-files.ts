import { AttachmentBuilder } from 'discord.js';
import { loadRunnerEnv } from '../config/env.js';
import { FILE_MAX_BYTES, FilesGatewayError, type BotFileInfo, type FilesGateway } from '../files/files-gateway.js';
import { createSsrfGuardedFetch } from '../runtime/ssrf-guard.js';

/** Erreur d'une opération `bc.files` : `code` vaut `file_not_found`, `file_too_large`, `file_quota_exceeded`… */
export class BcFilesError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'BcFilesError';
  }
}

export interface BcFiles {
  /** Écrit (ou remplace) le fichier. `data` : texte, octets ; `encoding: 'base64'` décode un texte base64. */
  put(
    path: string,
    data: string | Uint8Array,
    options?: { contentType?: string; encoding?: 'utf8' | 'base64' },
  ): Promise<BotFileInfo>;
  /** Contenu du fichier (octets) ; rejette `file_not_found` s'il n'existe pas. */
  get(path: string): Promise<Uint8Array>;
  /** Contenu du fichier en texte UTF-8 (`encoding: 'base64'` pour des octets quelconques). */
  getText(path: string, options?: { encoding?: 'utf8' | 'base64' }): Promise<string>;
  /** Fichiers du bot sous `prefix`, par chemin (`limit` 1000 au plus, `after` pour paginer). */
  list(prefix?: string, options?: { limit?: number; after?: string }): Promise<BotFileInfo[]>;
  /** Supprime le fichier ; faux s'il n'existait pas. */
  delete(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /**
   * Lien de lecture : temporaire (1 h par défaut, 10080 minutes au plus), ou sans expiration avec `permanent: true`
   * (`$fileURL[chemin;permanent]`) ; un lien permanent ne meurt qu'avec le fichier.
   */
  url(path: string, options?: { minutes?: number; permanent?: boolean }): Promise<string>;
  /**
   * Télécharge une adresse http(s) et la range dans les fichiers du bot (`$fileSaveURL`). Rejette `file_invalid_url`,
   * `file_download_failed` ou `file_too_large` (25 Mo).
   */
  saveFromUrl(path: string, url: string, options?: { contentType?: string }): Promise<BotFileInfo>;
  /** Nombre de fichiers du bot sous `prefix` (`$fileCount`), 1000 au plus. */
  count(prefix?: string): Promise<number>;
  /**
   * Garde l'image envoyée dans une modale (`$saveUploadedImage`) : `upload` est la pièce jointe de discord.js
   * (`interaction.fields.getUploadedFiles(id).first()`) ou son adresse. Le fichier doit être une image PNG, JPEG, GIF
   * ou WebP de 10 Mo au plus (`file_not_image`, `file_too_large`). Rend son lien permanent. `path` par défaut :
   * `uploads/<id de la pièce jointe>.<extension>`.
   */
  saveUpload(upload: string | { url: string; id?: string }, path?: string): Promise<string>;
  /**
   * Pièce jointe (`$fileAttach`) : lit le fichier et rend un `AttachmentBuilder` à mettre dans `files: [...]`.
   * 10 Mo au plus (limite d'envoi de Discord), sinon rejette `file_too_large_to_attach`. `name` : nom affiché, par défaut la fin du chemin.
   */
  attach(path: string, name?: string): Promise<AttachmentBuilder>;
  /** Code de la dernière erreur d'une opération `bc.files`, vide si elle a réussi. */
  lastError(): string;
}

/** Taille maximale d'un fichier, en octets. */
export const BC_FILES_MAX_BYTES = FILE_MAX_BYTES;

/** Taille maximale d'un fichier joint à un message, en octets. */
export const BC_FILES_MAX_ATTACH_BYTES = 10 * 1024 * 1024;

/** Nom du fichier joint : le nom demandé, sinon la fin du chemin ; sans `/` ni `\\` ; une extension est toujours présente (`.bin`). */
export function botFileAttachName(path: string, requested?: string): string {
  let name = requested && requested.trim() !== '' ? requested.trim() : path;
  name = name
    .slice(name.lastIndexOf('/') + 1)
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/\u0000-\u001f]/g, '')
    .trim();
  if (name === '') {
    name = 'file';
  }
  return /\.[A-Za-z0-9]{1,8}$/.test(name) ? name : `${name}.bin`;
}

/** Taille maximale d'une image gardée depuis une modale, en octets. */
export const BC_FILES_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Type MIME d'une image d'après ses premiers octets (PNG, JPEG, GIF, WebP), sinon chaîne vide. */
export function botFileImageType(bytes: Uint8Array): string {
  const starts = (magic: number[], at = 0): boolean => magic.every((value, index) => bytes[at + index] === value);
  if (starts([0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return '';
}

let guardedDownloadFetch: typeof fetch | undefined;

/** Fetch des téléchargements : en mode pool (plusieurs bots par processus), adresses publiques seulement. */
function downloadFetch(): typeof fetch {
  if (loadRunnerEnv().poolMode) {
    guardedDownloadFetch ??= createSsrfGuardedFetch(globalThis.fetch.bind(globalThis));
    return guardedDownloadFetch;
  }
  return globalThis.fetch.bind(globalThis);
}

/** Télécharge `url` (http ou https, 25 Mo au plus, 20 s). Mêmes codes que `$fileSaveURL`. */
export async function downloadBotFileSource(
  url: string,
  fetchImpl: typeof fetch,
): Promise<{ data: Uint8Array; contentType: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    throw new FilesGatewayError('file_invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FilesGatewayError('file_invalid_url');
  }
  let response: Response;
  try {
    response = await fetchImpl(parsed, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    const refused = error instanceof Error && /not allowed|only http/.test(error.message);
    throw new FilesGatewayError(refused ? 'file_invalid_url' : 'file_download_failed');
  }
  if (response.status !== 200 || !response.body) {
    throw new FilesGatewayError('file_download_failed');
  }
  if (Number(response.headers.get('content-length') ?? 0) > FILE_MAX_BYTES) {
    throw new FilesGatewayError('file_too_large');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > FILE_MAX_BYTES) {
        throw new FilesGatewayError('file_too_large');
      }
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof FilesGatewayError ? error : new FilesGatewayError('file_download_failed');
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { data, contentType: (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '' };
}

const URL_DEFAULT_MINUTES = 60;
const URL_MAX_MINUTES = 7 * 24 * 60;

function toBytes(data: string | Uint8Array, encoding: 'utf8' | 'base64' | undefined): Uint8Array {
  if (typeof data !== 'string') {
    return data;
  }
  if (encoding === 'base64') {
    return new Uint8Array(Buffer.from(data, 'base64'));
  }
  return new TextEncoder().encode(data);
}

/**
 * `bc.files` : mêmes opérations et mêmes codes d'erreur que `$fileUpload`, `$fileRead`, `$fileList`, `$fileDelete`,
 * `$fileExists` et `$fileURL` en BDFD. Une opération qui échoue REJETTE avec une erreur dont `code` est le code ;
 * sans passerelle (runner self-hosted), tout rejette `files_unavailable`.
 */
export function createBcFiles(
  gateway: () => FilesGateway | null,
  botId: () => string,
  fetchImpl: () => typeof fetch = downloadFetch,
): BcFiles {
  let lastError = '';
  async function run<T>(op: (gw: FilesGateway, id: string) => Promise<T>): Promise<T> {
    lastError = '';
    const gw = gateway();
    const id = botId();
    try {
      if (!gw || !id) {
        throw new FilesGatewayError('files_unavailable');
      }
      return await op(gw, id);
    } catch (error) {
      lastError = error instanceof FilesGatewayError ? error.code : 'files_unavailable';
      throw new BcFilesError(lastError);
    }
  }
  return {
    put: (path, data, options) =>
      run((gw, id) => gw.put(id, String(path), toBytes(data, options?.encoding), options?.contentType ?? '')),
    get: (path) => run(async (gw, id) => (await gw.get(id, String(path))).data),
    getText: (path, options) =>
      run(async (gw, id) => {
        const { data } = await gw.get(id, String(path));
        return options?.encoding === 'base64' ? Buffer.from(data).toString('base64') : new TextDecoder().decode(data);
      }),
    list: (prefix, options) =>
      run((gw, id) =>
        gw.list(id, String(prefix ?? ''), Math.min(1000, Math.max(1, Math.floor(options?.limit ?? 100))), options?.after ?? ''),
      ),
    delete: (path) => run((gw, id) => gw.delete(id, String(path))),
    exists: (path) => run((gw, id) => gw.exists(id, String(path))),
    url: (path, options) => {
      const minutes = Math.min(URL_MAX_MINUTES, Math.max(1, Math.floor(options?.minutes ?? URL_DEFAULT_MINUTES)));
      return run((gw, id) => gw.url(id, String(path), minutes * 60, options?.permanent === true));
    },
    saveFromUrl: (path, url, options) =>
      run(async (gw, id) => {
        const file = await downloadBotFileSource(url, fetchImpl());
        return gw.put(id, String(path), file.data, options?.contentType ?? file.contentType);
      }),
    count: (prefix) => run(async (gw, id) => (await gw.list(id, String(prefix ?? ''), 1000, '')).length),
    saveUpload: (upload, path) =>
      run(async (gw, id) => {
        const source = typeof upload === 'string' ? { url: upload } : upload;
        if (!source || typeof source.url !== 'string' || source.url === '') {
          throw new FilesGatewayError('file_upload_missing');
        }
        const file = await downloadBotFileSource(source.url, fetchImpl());
        const type = botFileImageType(file.data);
        if (type === '') {
          throw new FilesGatewayError('file_not_image');
        }
        if (file.data.byteLength > BC_FILES_MAX_IMAGE_BYTES) {
          throw new FilesGatewayError('file_too_large');
        }
        const unique = /^[0-9]{1,20}$/.test(String(source.id ?? '')) ? String(source.id) : String(Date.now());
        const target = path && String(path).trim() !== '' ? String(path).trim() : `uploads/${unique}.${type.slice(6)}`;
        await gw.put(id, target, file.data, type);
        return gw.url(id, target, URL_DEFAULT_MINUTES * 60, true);
      }),
    attach: (path, name) =>
      run(async (gw, id) => {
        const { data } = await gw.get(id, String(path));
        if (data.length > BC_FILES_MAX_ATTACH_BYTES) {
          throw new FilesGatewayError('file_too_large_to_attach');
        }
        return new AttachmentBuilder(Buffer.from(data), { name: botFileAttachName(String(path), name) });
      }),
    lastError: () => lastError,
  };
}
