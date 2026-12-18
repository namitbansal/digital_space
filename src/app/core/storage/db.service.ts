import { Injectable } from '@angular/core';
import { EncryptedAttachmentRecord } from '../models/vault.models';
import { normalizeUsername } from '../utils/username';

const DB_VERSION = 1;
const LEGACY_DB_NAME = 'vault';

@Injectable({ providedIn: 'root' })
export class DbService {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private scopeUsername: string | null = null;
  private ephemeralMode = false;
  private readonly memoryKv = new Map<string, unknown>();
  private readonly memoryAttachments = new Map<string, EncryptedAttachmentRecord>();

  setUserScope(username: string | null): void {
    const next = username ? normalizeUsername(username) : null;
    if (this.scopeUsername === next) return;
    this.scopeUsername = next;
    this.dbPromise = null;
    this.clearEphemeralData();
  }

  getUserScope(): string | null {
    return this.scopeUsername;
  }

  /** Online-only sessions — data stays in memory until lock. */
  setEphemeralMode(enabled: boolean): void {
    this.ephemeralMode = enabled;
    if (!enabled) {
      this.clearEphemeralData();
    }
  }

  isEphemeralMode(): boolean {
    return this.ephemeralMode;
  }

  /** Permanently remove this username's IndexedDB (`vault-{username}`). */
  async deleteUserDatabase(username: string): Promise<void> {
    const normalized = normalizeUsername(username);
    if (this.scopeUsername === normalized) {
      if (this.dbPromise) {
        try {
          const db = await this.dbPromise;
          db.close();
        } catch {
          /* connection may already be closed */
        }
      }
      this.dbPromise = null;
      this.scopeUsername = null;
      this.ephemeralMode = false;
      this.clearEphemeralData();
    }

    const name = `vault-${normalized}`;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Could not delete local vault database'));
      req.onblocked = () => reject(new Error('LOCAL_DB_BLOCKED'));
    });
  }

  private clearEphemeralData(): void {
    this.memoryKv.clear();
    this.memoryAttachments.clear();
  }

  private dbName(): string {
    return this.scopeUsername ? `vault-${this.scopeUsername}` : LEGACY_DB_NAME;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const name = this.dbName();
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('attachments')) {
          db.createObjectStore('attachments', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbPromise;
  }

  private txDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  async kvGet<T = unknown>(key: string): Promise<T | undefined> {
    if (this.ephemeralMode) {
      return this.memoryKv.get(key) as T | undefined;
    }
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result?.value as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    if (this.ephemeralMode) {
      this.memoryKv.set(key, value);
      return;
    }
    const db = await this.openDb();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ key, value });
    await this.txDone(tx);
  }

  async kvDelete(key: string): Promise<void> {
    if (this.ephemeralMode) {
      this.memoryKv.delete(key);
      return;
    }
    const db = await this.openDb();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(key);
    await this.txDone(tx);
  }

  async attachmentPut(record: unknown): Promise<void> {
    if (this.ephemeralMode) {
      const typed = record as EncryptedAttachmentRecord;
      if (typed?.id) this.memoryAttachments.set(typed.id, typed);
      return;
    }
    const db = await this.openDb();
    const tx = db.transaction('attachments', 'readwrite');
    tx.objectStore('attachments').put(record);
    await this.txDone(tx);
  }

  async attachmentDelete(id: string): Promise<void> {
    if (this.ephemeralMode) {
      this.memoryAttachments.delete(id);
      return;
    }
    const db = await this.openDb();
    const tx = db.transaction('attachments', 'readwrite');
    tx.objectStore('attachments').delete(id);
    await this.txDone(tx);
  }

  async attachmentGet(id: string): Promise<EncryptedAttachmentRecord | undefined> {
    if (this.ephemeralMode) {
      return this.memoryAttachments.get(id);
    }
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('attachments', 'readonly');
      const req = tx.objectStore('attachments').get(id);
      req.onsuccess = () => resolve(req.result as EncryptedAttachmentRecord | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  async attachmentListAll(): Promise<EncryptedAttachmentRecord[]> {
    if (this.ephemeralMode) {
      return Array.from(this.memoryAttachments.values());
    }
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('attachments', 'readonly');
      const req = tx.objectStore('attachments').getAll();
      req.onsuccess = () => resolve((req.result || []) as EncryptedAttachmentRecord[]);
      req.onerror = () => reject(req.error);
    });
  }
}
