import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  createEntry,
  getEntry,
  listEntries,
  receiptsForRow,
  runAction,
} from '@/api/local-service'
import {
  entryKey,
  listRows,
  resetReceipts,
  resetRows,
  resetStoreCache,
  saveRows,
  storageKey,
  subscribeStore,
} from '@/data/local-store'
import { MODULES } from '@/data/modules'
import type { EntryRow } from '@/data/types'

// node 环境没有浏览器 localStorage，这里按浏览器语义模拟一份，
// 并在 setItem 时分发 storage 事件（浏览器里只有「其他页签」会收到，这里同步派发即可）。
type StorageListener = (event: StorageEvent) => void

class StorageEvent {
  key: string
  newValue: string | null
  constructor(key: string, newValue: string | null) {
    this.key = key
    this.newValue = newValue
  }
}

function installWindowMock() {
  const map = new Map<string, string>()
  const listeners = new Set<StorageListener>()
  const windowMock = {
    localStorage: {
      getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
      setItem: (key: string, value: string) => {
        map.set(key, value)
        for (const listener of listeners) {
          listener(new StorageEvent(key, value))
        }
      },
      removeItem: (key: string) => {
        map.delete(key)
        for (const listener of listeners) {
          listener(new StorageEvent(key, null))
        }
      },
    },
    addEventListener: (_name: string, listener: StorageListener) => {
      listeners.add(listener)
    },
    removeEventListener: (_name: string, listener: StorageListener) => {
      listeners.delete(listener)
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).window = windowMock
  return { windowMock, map }
}

function resetAll() {
  resetStoreCache()
  MODULES.forEach((m) => resetRows(m.key))
  resetReceipts()
}

function makeRow(id: number, values: Record<string, string>, status = '草稿'): EntryRow {
  return {
    id,
    status,
    pending: status !== '已确认',
    abnormal: false,
    version: 1,
    ...values,
  }
}

describe('隐患上报与维修下达的并发与回执', () => {
  let mock: ReturnType<typeof installWindowMock>

  beforeEach(() => {
    mock = installWindowMock()
    resetAll()
  })

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).window
  })

  it('已实际确认的隐患不会被另一个工作台的旧缓存覆盖回草稿（storage 事件同步）', async () => {
    const draft = listRows('finding').find((row) => row.status === '草稿')!
    // 隐患上报要求所在桩号有已确认区段，先造一条。
    const pile = String(draft['所在桩号'])
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-1', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-1' }, '已确认'),
    ])

    const results: string[] = []
    const unsubscribe = subscribeStore((moduleKey) => {
      if (moduleKey === 'finding') {
        results.push(`synced:${getEntry('finding', Number(draft.id))?.status}`)
      }
    })

    const result = await runAction('finding', Number(draft.id), '上报隐患')
    expect(result.ok).toBe(true)

    // 模拟另一个页签写入同一条隐患（已确认），本页应通过 storage 事件刷新缓存。
    const confirmed = listRows('finding').find((row) => Number(row.id) === Number(draft.id))!
    expect(confirmed.status).toBe('已确认')
    const foreign = { ...confirmed, 附注: '另一页签写入', version: confirmed.version + 1 }
    mock.windowMock.localStorage.setItem(entryKey('finding'), JSON.stringify([foreign]))

    expect(getEntry('finding', Number(draft.id))?.status).toBe('已确认')
    expect(results).toContain('synced:已确认')
    unsubscribe()
  })

  it('维修只绑定真实进入本次下达的隐患：同桩号两条记录不串号', async () => {
    const pile = 'K12+000'
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-1', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-1' }, '已确认'),
    ])
    // 同桩号的 R-15（先确认后撤回）与 R-16（确认）。
    saveRows('finding', [
      makeRow(15, { 隐患类型: '腐蚀', 发现时刻: 't1', 所在桩号: pile, 登记编号: 'R-15' }, '已确认'),
      makeRow(16, { 隐患类型: '泄漏', 发现时刻: 't2', 所在桩号: pile, 登记编号: 'R-16' }, '已确认'),
    ])
    saveRows('repair', [
      makeRow(101, { 维修编号: 'W-1', 维修内容: 'R-15', 下达时刻: 't', 登记编号: 'W-1' }, '草稿'),
    ])

    // 显式按 R-15 编号下达，受理且回执绑定 R-15。
    const accepted = await runAction('repair', 101, '下达维修')
    expect(accepted.ok).toBe(true)
    expect(accepted.receipt?.sourceRef?.businessKey).toBe('R-15')
    expect(getEntry('repair', 101)?.sourceRef?.id).toBe(15)

    // 撤回 R-15：重开仍显示已撤回。
    const withdrawn = await runAction('finding', 15, '撤回记录')
    expect(withdrawn.ok).toBe(true)
    expect(getEntry('finding', 15)?.status).toBe('已撤回')
    expect(getEntry('finding', 15)?.abnormal).toBe(true)

    // 已获准的维修仍可顺原编号找回原受理结论。
    const repairReceipts = receiptsForRow('repair', 101)
    const acceptReceipt = repairReceipts.find((r) => r.outcome === 'accepted')
    expect(acceptReceipt?.sourceRef?.businessKey).toBe('R-15')
    expect(getEntry('repair', 101)?.status).toBe('已确认')
  })

  it('撤回先使隐患失去资格时，维修下达被拒绝，且不会产生第二条维修', async () => {
    const pile = 'K13+000'
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-2', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-2' }, '已确认'),
    ])
    saveRows('finding', [
      makeRow(15, { 隐患类型: '腐蚀', 发现时刻: 't1', 所在桩号: pile, 登记编号: 'R-15' }, '已确认'),
      makeRow(16, { 隐患类型: '泄漏', 发现时刻: 't2', 所在桩号: pile, 登记编号: 'R-16' }, '已确认'),
    ])
    saveRows('repair', [
      makeRow(202, { 维修编号: 'W-2', 维修内容: 'R-15', 下达时刻: 't', 登记编号: 'W-2' }, '草稿'),
    ])

    // 先撤回 R-15，使其失去下达资格。
    await runAction('finding', 15, '撤回记录')

    // 再对指向 R-15 的维维修下达：拒绝，不能改挂 R-16。
    const rejected = await runAction('repair', 202, '下达维修')
    expect(rejected.ok).toBe(false)
    expect(rejected.receipt?.outcome).toBe('rejected')
    expect(getEntry('repair', 202)?.status).toBe('草稿')
    expect(getEntry('repair', 202)?.sourceRef).toBeUndefined()

    // 同一次办理重放：找回的是同一张拒绝回执，而不是新建一张。
    const replay = await runAction('repair', 202, '下达维修')
    expect(replay.idempotent).toBe(true)
    expect(replay.receipt?.id).toBe(rejected.receipt?.id)
    expect(receiptsForRow('repair', 202).filter((r) => r.action === '下达维修')).toHaveLength(1)
  })

  it('同桩号多条已确认隐患且未指明编号时拒绝下达，避免串号', async () => {
    const pile = 'K14+000'
    saveRows('finding', [
      makeRow(15, { 隐患类型: '腐蚀', 发现时刻: 't1', 所在桩号: pile, 登记编号: 'R-15' }, '已确认'),
      makeRow(16, { 隐患类型: '泄漏', 发现时刻: 't2', 所在桩号: pile, 登记编号: 'R-16' }, '已确认'),
    ])
    saveRows('repair', [
      makeRow(303, { 维修编号: 'W-3', 维修内容: pile, 下达时刻: 't', 登记编号: 'W-3' }, '草稿'),
    ])
    const result = await runAction('repair', 303, '下达维修')
    expect(result.ok).toBe(false)
    expect(result.receipt?.outcome).toBe('rejected')
  })

  it('已撤回是终态：重开仍显示撤回，再次动作被拒绝', async () => {
    const pile = 'K15+000'
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-3', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-3' }, '已确认'),
    ])
    saveRows('finding', [
      makeRow(20, { 隐患类型: '腐蚀', 发现时刻: 't', 所在桩号: pile, 登记编号: 'R-20' }, '已确认'),
    ])
    await runAction('finding', 20, '撤回记录')
    const again = await runAction('finding', 20, '上报隐患')
    expect(again.ok).toBe(false)
    expect(again.receipt?.outcome).toBe('rejected')
    expect(getEntry('finding', 20)?.status).toBe('已撤回')
  })

  it('重复点击同一动作命中同一回执（幂等），不重复落盘', async () => {
    const pile = 'K16+000'
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-4', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-4' }, '已确认'),
    ])
    saveRows('finding', [
      makeRow(21, { 隐患类型: '腐蚀', 发现时刻: 't', 所在桩号: pile, 登记编号: 'R-21' }, '草稿'),
    ])
    const first = await runAction('finding', 21, '上报隐患')
    const second = await runAction('finding', 21, '上报隐患')
    expect(first.ok).toBe(true)
    expect(second.idempotent).toBe(true)
    expect(second.receipt?.id).toBe(first.receipt?.id)
    expect(receiptsForRow('finding', 21)).toHaveLength(1)
    expect(getEntry('finding', 21)?.version).toBe(2)
  })

  it('连续 5 次上报：点击到下一次计时器回调开始的时间中位数在 30ms 内（与区段量无关）', async () => {
    const measure = (segmentCount: number) =>
      new Promise<number[]>((resolve) => {
        const segments: EntryRow[] = Array.from({ length: segmentCount }, (_, index) =>
          makeRow(index + 1, {
            区段编号: `SEG-${index}`,
            起点桩号: `K${index}`,
            终点桩号: `K${index}`,
            登记编号: `SEG-${index}`,
          }),
        )
        saveRows('segment', segments)
        const pile = 'K-PERF'
        saveRows('segment', [
          ...segments,
          makeRow(segmentCount + 1, {
            区段编号: 'SEG-CONFIRMED',
            起点桩号: pile,
            终点桩号: pile,
            登记编号: 'SEG-CONFIRMED',
          }, '已确认'),
        ])

        const samples: number[] = []
        let clickCount = 0
        let clickAt = 0

        const click = () => {
          clickAt = performance.now()
          clickCount += 1
          // 同步部分只入队，真正的提交被推迟到下一个宏任务之后。
          void runAction('finding', 1000 + clickCount, '上报隐患').catch(() => undefined)
          setTimeout(timerCallback, 0)
        }

        const timerCallback = () => {
          samples.push(performance.now() - clickAt)
          if (clickCount < 5) {
            prepareNext()
          } else {
            resolve(samples)
          }
        }

        const prepareNext = () => {
          saveRows('finding', [
            makeRow(1000 + clickCount + 1, {
              隐患类型: '腐蚀',
              发现时刻: 't',
              所在桩号: pile,
              登记编号: `R-PERF-${clickCount + 1}`,
            }, '草稿'),
          ])
          click()
        }

        saveRows('finding', [
          makeRow(1001, { 隐患类型: '腐蚀', 发现时刻: 't', 所在桩号: pile, 登记编号: 'R-PERF-1' }, '草稿'),
        ])
        click()
      })

    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.floor(sorted.length / 2)]
    }

    const smallSamples = await measure(0)
    expect(smallSamples).toHaveLength(5)
    expect(median(smallSamples)).toBeLessThan(30)

    const largeSamples = await measure(26000)
    expect(largeSamples).toHaveLength(5)
    expect(median(largeSamples)).toBeLessThan(30)

    // 区段桶没有被隐患动作改写，26000 条仍完整。
    expect(listRows('segment')).toHaveLength(26001)
  })

  it('旧版单 key 数据会迁移到分桶结构', () => {
    const legacy = storageKey()
    const legacyPayload = {
      finding: [
        makeRow(88, { 隐患类型: '迁移', 发现时刻: 't', 所在桩号: 'K9', 登记编号: 'R-88' }, '草稿'),
      ],
    }
    // 直接写旧 key，并清掉内存缓存模拟冷启动；下一次读取触发迁移。
    mock.windowMock.localStorage.setItem(legacy, JSON.stringify(legacyPayload))
    resetStoreCache()

    const migratedRows = listRows('finding')
    expect(migratedRows.find((row) => Number(row.id) === 88)).toBeDefined()
    expect(mock.windowMock.localStorage.getItem(legacy)).toBeNull()
    const raw = mock.windowMock.localStorage.getItem(entryKey('finding'))
    expect(raw).not.toBeNull()
    const parsed = JSON.parse(raw!) as EntryRow[]
    expect(parsed.every((row) => typeof row.version === 'number')).toBe(true)
  })

  it('维修重开仍只继续原事项：已确认维修不能再次下达', async () => {
    const pile = 'K17+000'
    saveRows('finding', [
      makeRow(30, { 隐患类型: '腐蚀', 发现时刻: 't', 所在桩号: pile, 登记编号: 'R-30' }, '已确认'),
    ])
    saveRows('repair', [
      makeRow(404, { 维修编号: 'W-4', 维修内容: 'R-30', 下达时刻: 't', 登记编号: 'W-4' }, '草稿'),
    ])
    const first = await runAction('repair', 404, '下达维修')
    expect(first.ok).toBe(true)
    const reopen = await runAction('repair', 404, '下达维修')
    expect(reopen.idempotent).toBe(true)
    expect(reopen.receipt?.sourceRef?.businessKey).toBe('R-30')
    expect(listEntries('repair').items.filter((r) => r.status === '已确认')).toHaveLength(
      listEntries('repair').items.length,
    )
  })

  it('乐观锁：另一页签抢先改动后，本页动作被拒绝而不是覆盖', async () => {
    const pile = 'K19+000'
    saveRows('segment', [
      makeRow(1, { 区段编号: 'S-5', 起点桩号: pile, 终点桩号: pile, 登记编号: 'S-5' }, '已确认'),
    ])
    saveRows('finding', [
      makeRow(40, { 隐患类型: '腐蚀', 发现时刻: 't', 所在桩号: pile, 登记编号: 'R-40' }, '草稿'),
    ])

    // 另一页签在本页提交前先把 R-40 改成新版本。
    const foreign = { ...listRows('finding')[0], status: '待确认', version: 2 }
    mock.windowMock.localStorage.setItem(entryKey('finding'), JSON.stringify([foreign]))

    const result = await runAction('finding', 40, '上报隐患')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('其他工作台')
    // 本页缓存已对齐到持久层的新版本，没有覆盖回去。
    expect(getEntry('finding', 40)?.status).toBe('待确认')
    expect(getEntry('finding', 40)?.version).toBe(2)
  })

  it('createEntry 仍可正常登记并持久化', () => {    const before = listRows('finding').length
    const result = createEntry('finding', {
      隐患类型: '占压',
      发现时刻: '2026-12-09',
      所在桩号: 'K18+000',
    })
    expect(result.ok).toBe(true)
    expect(listRows('finding')).toHaveLength(before + 1)
    const created = listRows('finding').at(-1)!
    expect(created.status).toBe('草稿')
    expect(created.version).toBe(1)
  })
})
