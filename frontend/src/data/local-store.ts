import { MODULES } from './modules'
import { SEED_ROWS } from './seed'
import type { ActionReceipt, EntryRow, SeedEntryRow } from './types'

// 本地持久化。
// 旧版本把全部模块塞进一个 key（pipeline-patrol:entries）：任一条动作都会把 26000
// 条区段整体 JSON.stringify 一遍，是上报变慢、计时器被推迟的主要原因。现在按模块分桶
// （pipeline-patrol:entry:<模块>），隐患上报只写隐患这一桶，与区段多少无关。
const LEGACY_STORAGE_KEY = 'pipeline-patrol:entries'
const VERSION_KEY = 'pipeline-patrol:version'
const STORAGE_VERSION = 2
const ENTRY_KEY_PREFIX = 'pipeline-patrol:entry:'
const RECEIPTS_KEY = 'pipeline-patrol:receipts'
// 回执只留最近的一段，避免无限增长拖慢写入。
const RECEIPTS_LIMIT = 5000

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function stampVersion(rows: SeedEntryRow[] | EntryRow[]): EntryRow[] {
  return rows.map((row) => {
    if (typeof (row as EntryRow).version === 'number') {
      return row as EntryRow
    }
    return { ...(row as SeedEntryRow), version: 1 } as EntryRow
  })
}

function seedRows(key: string): EntryRow[] {
  return stampVersion(clone(SEED_ROWS[key] ?? []))
}

// 测试环境（node）没有 localStorage，退回到进程内内存，行为与浏览器保持一致。
type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function resolveStorage(): StorageLike | null {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null
  }
  return window.localStorage
}

const memoryFallback: Map<string, string> = new Map()
const memoryStorage: StorageLike = {
  getItem: (key) => (memoryFallback.has(key) ? memoryFallback.get(key)! : null),
  setItem: (key, value) => {
    memoryFallback.set(key, value)
  },
  removeItem: (key) => {
    memoryFallback.delete(key)
  },
}

function storage(): StorageLike {
  return resolveStorage() ?? memoryStorage
}

function entryKey(moduleKey: string): string {
  return `${ENTRY_KEY_PREFIX}${moduleKey}`
}

// 一次性把旧的单 key 数据迁到分桶结构，迁移完删掉旧 key。
let migrated = false
function ensureVersion(): void {
  if (migrated) {
    return
  }
  const backing = storage()
  const legacyRaw = backing.getItem(LEGACY_STORAGE_KEY)
  if (legacyRaw) {
    try {
      const legacy = JSON.parse(legacyRaw) as Record<string, SeedEntryRow[]>
      // 首次升级时旧库是权威数据，整体按模块分桶（含版本号）落盘。
      for (const moduleKey of Object.keys(legacy)) {
        backing.setItem(entryKey(moduleKey), JSON.stringify(stampVersion(legacy[moduleKey])))
      }
    } catch {
      // 旧数据损坏时忽略，下面按种子重建。
    }
    backing.removeItem(LEGACY_STORAGE_KEY)
  }
  backing.setItem(VERSION_KEY, String(STORAGE_VERSION))
  migrated = true
}

// 内存缓存：每个模块独立缓存，动作只改自己那桶，不再重建全量对象。
const rowCache: Map<string, EntryRow[]> = new Map()
let receiptCache: ActionReceipt[] | null = null

// 派生索引：已确认区段的桩号集合。隐患上报要校验区段是否确认，靠索引避免每次扫描全量。
const derivedIndex: Map<string, Set<string>> = new Map()

function rebuildSegmentIndex(): Set<string> {
  const piles = new Set(
    listRows('segment')
      .filter((row) => row.status === '已确认')
      .map((row) => String(row['起点桩号'] ?? '')),
  )
  derivedIndex.set('segment:confirmed-pile', piles)
  return piles
}

/** 已确认管线区段的起点桩号集合（懒建并随写更新）。 */
export function confirmedSegmentPiles(): Set<string> {
  return derivedIndex.get('segment:confirmed-pile') ?? rebuildSegmentIndex()
}

function readModuleRows(key: string): EntryRow[] {
  ensureVersion()
  const backing = storage()
  const raw = backing.getItem(entryKey(key))
  if (raw === null) {
    const seeded = seedRows(key)
    backing.setItem(entryKey(key), JSON.stringify(seeded))
    return seeded
  }
  try {
    return stampVersion(JSON.parse(raw) as EntryRow[])
  } catch {
    const seeded = seedRows(key)
    backing.setItem(entryKey(key), JSON.stringify(seeded))
    return seeded
  }
}

export function allRows(): Record<string, EntryRow[]> {
  const result: Record<string, EntryRow[]> = {}
  for (const meta of MODULES) {
    result[meta.key] = listRows(meta.key)
  }
  return result
}

export function listRows(key: string): EntryRow[] {
  const cached = rowCache.get(key)
  if (cached) {
    return cached
  }
  const rows = readModuleRows(key)
  rowCache.set(key, rows)
  return rows
}

// 跨页签读到最新的一桶；本页签的缓存在 storage 事件里已经同步，这里成本很低。
function freshRows(key: string): EntryRow[] {
  return listRows(key)
}

function writeRows(key: string, rows: EntryRow[]): void {
  ensureVersion()
  const stamped = stampVersion(rows)
  rowCache.set(key, stamped)
  if (key === 'segment') {
    rebuildSegmentIndex()
  }
  storage().setItem(entryKey(key), JSON.stringify(stamped))
}

export function saveRows(key: string, rows: EntryRow[]): void {
  writeRows(key, rows)
  notify(key)
}

/**
 * 乐观锁写入：仅当持久层里该记录仍是 expectedVersion 时才落盘。
 * 另一个页签抢先改过（版本号已变）时返回 false，调用方据此拒绝而不是覆盖。
 */
export function commitRows(
  key: string,
  rows: EntryRow[],
  expectedVersion: number,
  rowId: number,
): boolean {
  ensureVersion()
  const persisted = readModuleRows(key)
  const current = persisted.find((row) => Number(row.id) === Number(rowId))
  if (!current || current.version !== expectedVersion) {
    rowCache.set(key, persisted)
    return false
  }
  writeRows(key, rows)
  notify(key)
  return true
}

export function resetRows(key: string): EntryRow[] {
  const rows = seedRows(key)
  writeRows(key, rows)
  notify(key)
  return rows
}

/** 清空全部受理/拒绝回执（测试重置用）。 */
export function resetReceipts(): void {
  writeReceipts([])
}

/** 清掉内存缓存与迁移标记，强制下一次读取回到持久层（测试冷启动模拟用）。 */
export function resetStoreCache(): void {
  rowCache.clear()
  receiptCache = null
  derivedIndex.clear()
  migrated = false
}

function readReceipts(): ActionReceipt[] {
  ensureVersion()
  const backing = storage()
  const raw = backing.getItem(RECEIPTS_KEY)
  if (raw === null) {
    return []
  }
  try {
    return JSON.parse(raw) as ActionReceipt[]
  } catch {
    return []
  }
}

export function listReceipts(): ActionReceipt[] {
  if (receiptCache === null) {
    receiptCache = readReceipts()
  }
  return receiptCache
}

function writeReceipts(receipts: ActionReceipt[]): void {
  ensureVersion()
  const trimmed = receipts.length > RECEIPTS_LIMIT ? receipts.slice(-RECEIPTS_LIMIT) : receipts
  receiptCache = trimmed
  storage().setItem(RECEIPTS_KEY, JSON.stringify(trimmed))
}

/** 追加一张受理/拒绝回执，返回落盘后的回执。 */
export function appendReceipt(receipt: ActionReceipt): ActionReceipt {
  const next = [...listReceipts(), receipt]
  writeReceipts(next)
  return receipt
}

export function nextReceiptId(): number {
  return listReceipts().reduce((max, item) => Math.max(max, item.id), 0) + 1
}

export function findReceipt(fingerprint: string): ActionReceipt | undefined {
  return listReceipts().find((item) => item.fingerprint === fingerprint)
}

// ---- 跨页签同步：另一个工作台落盘后，本页签刷新对应模块的缓存并通知视图 ----

type StoreListener = (moduleKey: string) => void
const listeners = new Set<StoreListener>()

export function subscribeStore(listener: StoreListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(moduleKey: string): void {
  for (const listener of listeners) {
    try {
      listener(moduleKey)
    } catch {
      // 监听器异常不影响落盘。
    }
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (!event.key) {
    return
  }
  if (event.key.startsWith(ENTRY_KEY_PREFIX)) {
    const moduleKey = event.key.slice(ENTRY_KEY_PREFIX.length)
    rowCache.delete(moduleKey)
    if (moduleKey === 'segment') {
      derivedIndex.delete('segment:confirmed-pile')
    }
    notify(moduleKey)
  } else if (event.key === RECEIPTS_KEY) {
    receiptCache = null
  }
}

if (typeof globalThis !== 'undefined') {
  // 防止测试环境反复挂载模块时重复绑定。
  const guard = globalThis as unknown as { __patrolStoreBound?: boolean }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !guard.__patrolStoreBound) {
    window.addEventListener('storage', handleStorageEvent)
    guard.__patrolStoreBound = true
  }
}

export function storageKey(): string {
  return LEGACY_STORAGE_KEY
}

export { freshRows, entryKey, RECEIPTS_KEY }
