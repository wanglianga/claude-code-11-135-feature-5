/**
 * IndexedDB 存档：保存“程序身份 + 精确源码 + 断点/设置 + 完整机器态/调试态”。
 * 恢复时用存档源码重新汇编并校验程序身份，再回填机器态，
 * 因此刷新页面后仍可回到当时的 PC、寄存器、内存与暂停原因继续调试。
 */
import { DebugState, EngineMode, MachineState } from './types';
import { newId } from './util';

const DB_NAME = 'asm-studio-db';
const DB_VERSION = 1;
const STORE = 'sessions';

export interface SavedSessionRecord {
  /** 存档记录自身 id */
  id: string;
  /** 用户可读的存档名 */
  name: string;
  savedAt: number;
  /** 程序身份：内容哈希 id 与源码指纹 */
  programId: string;
  sourceHash: string;
  /** 装载时的精确源码（恢复后重新汇编） */
  source: string;
  programName: string;
  /** 断点源码行（1-based） */
  breakpoints: number[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  /** 保存时已执行指令数（列表展示用，完整机器态在 machine 中） */
  steps: number;
  /** 完整机器态 */
  machine: MachineState;
  /** 调试器状态/暂停原因 */
  debug: DebugState;
}

/** 列表用的轻量元信息（不含大数组也无妨，记录本身不大）。 */
export type SavedSessionMeta = Omit<SavedSessionRecord, 'source' | 'machine'>;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('savedAt', 'savedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('打开 IndexedDB 失败'));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const store = transaction.objectStore(STORE);
        const request = run(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
        transaction.oncomplete = () => db.close();
        transaction.onerror = () => {
          db.close();
          reject(transaction.error ?? new Error('IndexedDB 事务失败'));
        };
      }),
  );
}

export async function putSession(record: SavedSessionRecord): Promise<SavedSessionRecord> {
  await tx('readwrite', (store) => store.put(record));
  return record;
}

export async function getSession(id: string): Promise<SavedSessionRecord | undefined> {
  return tx<SavedSessionRecord | undefined>('readonly', (store) => store.get(id) as IDBRequest<SavedSessionRecord | undefined>);
}

export async function getAllSessions(): Promise<SavedSessionRecord[]> {
  const all = await tx<SavedSessionRecord[]>('readonly', (store) => store.getAll() as IDBRequest<SavedSessionRecord[]>);
  return all.sort((a, b) => b.savedAt - a.savedAt);
}

export async function deleteSession(id: string): Promise<void> {
  await tx('readwrite', (store) => store.delete(id));
}

export function createSessionRecord(input: Omit<SavedSessionRecord, 'id' | 'savedAt'>): SavedSessionRecord {
  return { ...input, id: newId('sess'), savedAt: Date.now() };
}

/**
 * 校验/清洗从 IndexedDB 读出的机器态，防止损坏数据导致渲染或执行异常。
 * 不合法时返回 null（调用方回退到装载初态）。
 */
export function sanitizeMachine(raw: unknown, instructionCount: number): MachineState | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Partial<MachineState>;
  if (!Array.isArray(m.regs) || m.regs.length !== 4) return null;
  if (!m.regs.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535)) return null;
  if (!Array.isArray(m.mem) || m.mem.length !== 256) return null;
  if (!m.mem.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535)) return null;
  if (typeof m.pc !== 'number' || !Number.isInteger(m.pc) || m.pc < 0 || m.pc > instructionCount) return null;
  if (typeof m.steps !== 'number' || !Number.isInteger(m.steps) || m.steps < 0) return null;
  const fetchError =
    m.fetchError &&
    typeof m.fetchError === 'object' &&
    typeof (m.fetchError as { pc?: unknown }).pc === 'number' &&
    typeof (m.fetchError as { length?: unknown }).length === 'number'
      ? { pc: (m.fetchError as { pc: number }).pc, length: (m.fetchError as { length: number }).length }
      : null;
  return {
    regs: m.regs.slice(),
    mem: m.mem.slice(),
    pc: m.pc,
    steps: m.steps,
    halted: Boolean(m.halted),
    fetchError,
  };
}
