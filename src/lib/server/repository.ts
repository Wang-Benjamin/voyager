import "server-only";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDemo, required } from "./config";
import { AppError } from "./errors";
import { googleReferences } from "../domain/place-storage";
import type { Itinerary } from "../domain/schema";

function persistentValue(collection: string, value: unknown) {
  return collection === "plans" &&
    value &&
    typeof value === "object" &&
    "days" in value &&
    Array.isArray(value.days)
    ? googleReferences(value as Itinerary)
    : value;
}

type Document = Record<string, unknown>;
type Database = Record<string, Record<string, Document>>;
export interface Transaction {
  get<T>(collection: string, id: string): Promise<T | null>;
  set(collection: string, id: string, data: unknown): void;
  delete(collection: string, id: string): void;
}
export interface Repository {
  get<T>(collection: string, id: string): Promise<T | null>;
  list<T>(collection: string, field: string, value: string, max?: number): Promise<T[]>;
  transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T>;
}

function checkKey(value: string) {
  if (!/^[a-zA-Z0-9_:.@-]{1,300}$/.test(value))
    throw new AppError(400, "INVALID_ID", "That item could not be found.");
}
export class FileRepository implements Repository {
  constructor(private directory = join(process.cwd(), ".data")) {}
  private async read(): Promise<Database> {
    try {
      return JSON.parse(await readFile(join(this.directory, "demo.json"), "utf8")) as Database;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }
  async get<T>(collection: string, id: string): Promise<T | null> {
    checkKey(collection);
    checkKey(id);
    return ((await this.read())[collection]?.[id] as T) ?? null;
  }
  async list<T>(collection: string, field: string, value: string, max = 100): Promise<T[]> {
    const docs = Object.values((await this.read())[collection] ?? {});
    const matching = docs.filter((doc) =>
      Array.isArray(doc[field]) ? (doc[field] as string[]).includes(value) : doc[field] === value,
    );
    if (field === "memberIds")
      matching.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return matching.slice(0, max) as T[];
  }
  async transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lock = join(this.directory, "write.lock");
    let acquired = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        await mkdir(lock);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          if (Date.now() - (await stat(lock)).mtimeMs > 30000)
            await rm(lock, { recursive: true, force: true });
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20));
      }
    }
    if (!acquired)
      throw new AppError(
        503,
        "BUSY",
        "Another change is still saving. Please try again in a moment.",
        true,
      );
    let temporary: string | undefined;
    try {
      const database = await this.read();
      const result = await callback({
        async get<U>(collection: string, id: string) {
          checkKey(collection);
          checkKey(id);
          return structuredClone((database[collection]?.[id] as U) ?? null);
        },
        set(collection, id, value) {
          checkKey(collection);
          checkKey(id);
          database[collection] ??= {};
          database[collection][id] = structuredClone(
            persistentValue(collection, value) as Document,
          );
        },
        delete(collection, id) {
          checkKey(collection);
          checkKey(id);
          if (database[collection]) delete database[collection][id];
        },
      });
      temporary = join(this.directory, `demo-${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(database), { mode: 0o600 });
      await rename(temporary, join(this.directory, "demo.json"));
      return result;
    } finally {
      if (temporary) await rm(temporary, { force: true }).catch(() => {});
      await rm(lock, { recursive: true, force: true });
    }
  }
}

export async function adminApp() {
  const { getApps, initializeApp, cert } = await import("firebase-admin/app");
  return (
    getApps()[0] ??
    initializeApp({
      credential: cert({
        projectId: required("FIREBASE_PROJECT_ID"),
        clientEmail: required("FIREBASE_CLIENT_EMAIL"),
        privateKey: required("FIREBASE_PRIVATE_KEY").replace(/\\n/g, "\n"),
      }),
    })
  );
}
class FirestoreRepository implements Repository {
  private async db() {
    const { getFirestore } = await import("firebase-admin/firestore");
    return getFirestore(await adminApp());
  }
  async get<T>(collection: string, id: string): Promise<T | null> {
    checkKey(collection);
    checkKey(id);
    const doc = await (await this.db()).collection(collection).doc(id).get();
    return doc.exists ? (doc.data() as T) : null;
  }
  async list<T>(collection: string, field: string, value: string, max = 100): Promise<T[]> {
    const db = await this.db();
    const filtered = db
      .collection(collection)
      .where(field, field === "memberIds" ? "array-contains" : "==", value);
    const query = (field === "memberIds" ? filtered.orderBy("updatedAt", "desc") : filtered).limit(
      max,
    );
    return (await query.get()).docs.map((doc) => doc.data() as T);
  }
  async transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
    const db = await this.db();
    return db.runTransaction(async (native) => {
      const changes: (() => void)[] = [];
      const result = await callback({
        async get<U>(collection: string, id: string) {
          checkKey(collection);
          checkKey(id);
          const doc = await native.get(db.collection(collection).doc(id));
          return doc.exists ? (doc.data() as U) : null;
        },
        set(collection, id, data) {
          checkKey(collection);
          checkKey(id);
          changes.push(() =>
            native.set(
              db.collection(collection).doc(id),
              persistentValue(collection, data) as Document,
            ),
          );
        },
        delete(collection, id) {
          checkKey(collection);
          checkKey(id);
          changes.push(() => native.delete(db.collection(collection).doc(id)));
        },
      });
      changes.forEach((change) => change());
      return result;
    });
  }
}
const globalRepositories = globalThis as typeof globalThis & {
  voyagerRepository?: Repository;
  voyagerRepositoryMode?: boolean;
};
export function repository() {
  if (
    !globalRepositories.voyagerRepository ||
    globalRepositories.voyagerRepositoryMode !== isDemo()
  ) {
    globalRepositories.voyagerRepository = isDemo()
      ? new FileRepository(process.env.DEMO_DATA_DIR)
      : new FirestoreRepository();
    globalRepositories.voyagerRepositoryMode = isDemo();
  }
  return globalRepositories.voyagerRepository;
}
