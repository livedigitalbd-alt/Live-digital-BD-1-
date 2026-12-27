import type { StudioLayer, StudioProject } from '../types/studio';
import { authFetch } from './privateAuth';

const DB_NAME = 'ldbd_animation_studio_v1';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_ASSETS = 'assets';

export interface StoredAssetMeta {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'svg' | 'svga' | 'video' | 'audio';
  createdAt: number;
  serverStored?: boolean;
  serverUrl?: string;
}

function openStudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        db.createObjectStore(STORE_ASSETS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open local studio database.'));
  });
}

function idbRun<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openStudioDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Database operation failed.'));
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
      })
  );
}

const memoryBlobUrlCache = new Map<string, string>();
const memoryBlobCache = new Map<string, Blob>();

export function generateStudioId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function saveStudioAssetBlob(
  blob: Blob,
  name: string,
  kind: 'image' | 'svg' | 'svga' | 'video' | 'audio',
  customId?: string
): Promise<StoredAssetMeta> {
  const id = customId || generateStudioId('asset');
  const mimeType =
    kind === 'svga'
      ? 'application/x-svga'
      : blob.type || (kind === 'svg' ? 'image/svg+xml' : 'application/octet-stream');
  const record = {
    id,
    name: name || id,
    mimeType,
    sizeBytes: blob.size,
    kind,
    blob,
    createdAt: Date.now(),
  };

  await idbRun(STORE_ASSETS, 'readwrite', (store) => store.put(record));
  memoryBlobCache.set(id, blob);
  if (memoryBlobUrlCache.has(id)) {
    URL.revokeObjectURL(memoryBlobUrlCache.get(id)!);
  }
  memoryBlobUrlCache.set(id, URL.createObjectURL(blob));

  let serverStored = false;
  let serverUrl: string | undefined;

  // Attempt secure server-side object storage upload (non-blocking fallback to IndexedDB if offline/Android local)
  if (blob.size <= 40 * 1024 * 1024) {
    try {
      const qs = new URLSearchParams({ id, name: name || id, kind });
      const res = await authFetch(`/api/studio/assets?${qs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': mimeType },
        body: blob,
      });
      if (res.ok) {
        const data = (await res.json()) as { id?: string; url?: string };
        if (data?.url) {
          serverStored = true;
          serverUrl = data.url;
          await idbRun(STORE_ASSETS, 'readwrite', (store) =>
            store.put({ ...record, serverStored: true, serverUrl })
          );
        }
      }
    } catch {
      // Offline / native WebView fallback keeps the blob safely in IndexedDB
    }
  }

  return {
    id,
    name: record.name,
    mimeType,
    sizeBytes: blob.size,
    kind,
    createdAt: record.createdAt,
    serverStored,
    serverUrl,
  };
}

export async function getStudioAssetBlob(assetId: string): Promise<Blob | null> {
  if (!assetId) return null;
  if (memoryBlobCache.has(assetId)) {
    return memoryBlobCache.get(assetId)!;
  }
  try {
    const rec = await idbRun<{ blob?: Blob; serverUrl?: string } | undefined>(
      STORE_ASSETS,
      'readonly',
      (store) => store.get(assetId)
    );
    if (rec?.blob instanceof Blob) {
      memoryBlobCache.set(assetId, rec.blob);
      return rec.blob;
    }
  } catch {
    // Fallback to server fetch below
  }

  try {
    const res = await authFetch(`/api/studio/assets/${encodeURIComponent(assetId)}`);
    if (res.ok) {
      const blob = await res.blob();
      memoryBlobCache.set(assetId, blob);
      try {
        await idbRun(STORE_ASSETS, 'readwrite', (store) =>
          store.put({
            id: assetId,
            name: assetId,
            mimeType: blob.type || 'application/octet-stream',
            sizeBytes: blob.size,
              kind: blob.type.startsWith('audio/')
                ? 'audio'
                : blob.type.startsWith('video/')
                  ? 'video'
                  : blob.type.includes('svga') || assetId.includes('svga')
                    ? 'svga'
                    : blob.type.includes('svg')
                      ? 'svg'
                      : 'image',
            blob,
            createdAt: Date.now(),
            serverStored: true,
            serverUrl: `/api/studio/assets/${encodeURIComponent(assetId)}`,
          })
        );
      } catch {
        // Ignore cache write errors
      }
      return blob;
    }
  } catch {
    // Unavailable
  }
  return null;
}

export async function getStudioAssetObjectUrl(assetId: string): Promise<string | null> {
  if (memoryBlobUrlCache.has(assetId)) {
    return memoryBlobUrlCache.get(assetId)!;
  }
  const blob = await getStudioAssetBlob(assetId);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  memoryBlobUrlCache.set(assetId, url);
  return url;
}

export function getCachedAssetObjectUrl(assetId?: string): string | undefined {
  if (!assetId) return undefined;
  return memoryBlobUrlCache.get(assetId);
}

export async function listStudioProjects(): Promise<StudioProject[]> {
  let localProjects: StudioProject[] = [];
  try {
    const res = await idbRun<StudioProject[]>(STORE_PROJECTS, 'readonly', (store) =>
      store.getAll()
    );
    localProjects = Array.isArray(res) ? res : [];
  } catch {
    localProjects = [];
  }

  // Merge with server-stored projects (latest updatedAt wins)
  try {
    const srvRes = await authFetch('/api/studio/projects', { cache: 'no-store' });
    if (srvRes.ok) {
      const data = (await srvRes.json()) as { projects?: StudioProject[] };
      if (Array.isArray(data.projects)) {
        const merged = new Map<string, StudioProject>();
        for (const p of localProjects) merged.set(p.id, p);
        for (const p of data.projects) {
          const prev = merged.get(p.id);
          if (!prev || p.updatedAt >= prev.updatedAt) {
            merged.set(p.id, p);
          }
        }
        return Array.from(merged.values()).sort((a, b) => b.updatedAt - a.updatedAt);
      }
    }
  } catch {
    // Keep local IndexedDB projects
  }

  return localProjects.sort((a, b) => b.updatedAt - a.updatedAt);
}

function stripTransientUrls(project: StudioProject): StudioProject {
  return {
    ...project,
    layers: project.layers.map((layer: StudioLayer) => ({
      ...layer,
      assetUrl: layer.assetId ? `/api/studio/assets/${encodeURIComponent(layer.assetId)}` : layer.assetUrl,
    })),
  };
}

export async function saveStudioProject(project: StudioProject): Promise<{
  project: StudioProject;
  syncedToServer: boolean;
}> {
  const cleanProject = stripTransientUrls({
    ...project,
    updatedAt: Date.now(),
  });

  await idbRun(STORE_PROJECTS, 'readwrite', (store) => store.put(cleanProject));

  let syncedToServer = false;
  try {
    const res = await authFetch('/api/studio/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cleanProject),
    });
    syncedToServer = res.ok;
  } catch {
    syncedToServer = false;
  }

  return { project: cleanProject, syncedToServer };
}

export async function deleteStudioProject(projectId: string): Promise<void> {
  await idbRun(STORE_PROJECTS, 'readwrite', (store) => store.delete(projectId)).catch(() => {});
  await authFetch(`/api/studio/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
  }).catch(() => {});
}

export function duplicateStudioProject(project: StudioProject): StudioProject {
  const now = Date.now();
  const cloned = structuredClone(project) as StudioProject;
  cloned.id = generateStudioId('proj');
  cloned.name = `${project.name} (Copy)`;
  cloned.createdAt = now;
  cloned.updatedAt = now;
  return cloned;
}
