import { MODULE_BY_KEY } from '@/data/modules'
import {
  allRows,
  appendReceipt,
  commitRows,
  confirmedSegmentPiles,
  findReceipt,
  freshRows,
  listReceipts,
  listRows,
  nextReceiptId,
  resetRows,
  saveRows,
} from '@/data/local-store'
import type {
  ActionReceipt,
  ActionResult,
  EntryRow,
  ModuleMeta,
  OverviewResult,
  PageResult,
  SourceRef,
} from '@/data/types'
import { domainFor } from '@/domain'
import { buildFingerprint, canTransition } from '@/domain/flow'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

// 让出一个宏任务：点击处理先同步结束，浏览器下一次计时器回调先跑，
// 真正的落盘放到后面，区段再多也不会推迟当前点击之后的计时回调。
function macrotask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function getEntry(key: string, id: number): EntryRow | undefined {
  return freshRows(key).find((row) => Number(row.id) === id)
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
    version: 1,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

type HoldVerdict = { ok: true; sourceRef?: SourceRef } | { ok: false; message: string }

// 隐患上报：所在桩号必须存在已确认的管线区段。走派生索引，不扫全量区段。
function evaluateFindingHold(row: EntryRow): HoldVerdict {
  const pile = String(row['所在桩号'] ?? '')
  if (!pile || !confirmedSegmentPiles().has(pile)) {
    return { ok: false, message: '所在管线区段尚未确认，无法上报隐患' }
  }
  return { ok: true }
}

// 维修下达：维修只对应真实进入本次下达操作的那一条隐患，同桩号多条记录不许串号。
function evaluateRepairHold(row: EntryRow): HoldVerdict {
  const findings = freshRows('finding')
  const content = String(row['维修内容'] ?? '').trim()
  const businessKey = String(row['登记编号'] ?? '').trim()

  // 先看是否显式指到某条隐患编号：指到了但它没确认（例如已撤回），直接拒绝，
  // 不能改挂到同桩号的另一条隐患上。
  const explicit = findings.find(
    (finding) =>
      String(finding['登记编号'] ?? '') === content ||
      String(finding['登记编号'] ?? '') === businessKey,
  )
  if (explicit) {
    if (explicit.status !== '已确认') {
      return {
        ok: false,
        message: `对应隐患${String(explicit['登记编号'] ?? '')}当前状态「${explicit.status}」，无法下达维修`,
      }
    }
    return { ok: true, sourceRef: toFindingRef(explicit) }
  }

  // 没有显式编号时，按桩号匹配已确认隐患；零条或多条都拒绝，避免串号。
  const candidates = findings.filter(
    (finding) =>
      finding.status === '已确认' &&
      (String(finding['所在桩号'] ?? '') === content ||
        String(finding['所在桩号'] ?? '') === businessKey),
  )
  if (candidates.length === 0) {
    return { ok: false, message: '对应隐患尚未确认，无法下达维修' }
  }
  if (candidates.length > 1) {
    return { ok: false, message: '同桩号存在多条已确认隐患，请在维修内容中填写具体隐患编号' }
  }
  return { ok: true, sourceRef: toFindingRef(candidates[0]) }
}

function toFindingRef(finding: EntryRow): SourceRef {
  return {
    module: 'finding',
    id: Number(finding.id),
    businessKey: String(finding['登记编号'] ?? ''),
    pile: String(finding['所在桩号'] ?? ''),
  }
}

function evaluateHold(meta: ModuleMeta, row: EntryRow, action: string): HoldVerdict {
  if (!meta.hold || meta.hold.action !== action) {
    return { ok: true }
  }
  if (meta.key === 'finding') {
    return evaluateFindingHold(row)
  }
  if (meta.key === 'repair') {
    return evaluateRepairHold(row)
  }
  return { ok: true }
}

// 同一页签内的动作串行提交，连续点击也按顺序落盘，不会互相覆盖。
let commitChain: Promise<unknown> = Promise.resolve()

export function runAction(key: string, id: number, action: string): Promise<ActionResult> {
  const task = commitChain.then(() => commitAction(key, id, action))
  // 链尾始终保持 resolved，单次失败不会阻断后续点击。
  commitChain = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

async function commitAction(key: string, id: number, action: string): Promise<ActionResult> {
  await macrotask()

  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }

  const rows = freshRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const current = rows[index]

  // 幂等：该记录对这个动作已经有过受理结论时，重放直接找回原回执，
  // 不产生第二条维修/第二次受理（状态机随后还会挡住重复办理）。
  const prior = receiptsForRow(key, id).find(
    (receipt) => receipt.action === action && receipt.outcome === 'accepted',
  )
  if (prior) {
    return { ok: true, message: prior.message, receipt: prior, idempotent: true }
  }

  const fingerprint = buildFingerprint(key, current, action)

  // 同一依据（版本+状态）下的重放：即使上次是被拒绝，也找回同一张拒绝回执。
  const existing = findReceipt(fingerprint)
  if (existing) {
    return { ok: existing.outcome === 'accepted', message: existing.message, receipt: existing, idempotent: true }
  }

  const transition = canTransition(current.status, action)
  if (!transition.ok) {
    return persistReceipt({
      ok: false,
      message: transition.reason ?? '当前状态不允许该操作',
      module: key,
      rowId: id,
      action,
      outcome: 'rejected',
      status: current.status,
      fingerprint,
      version: current.version,
    })
  }

  const hold = evaluateHold(meta, current, action)
  if (!hold.ok) {
    return persistReceipt({
      ok: false,
      message: hold.message,
      module: key,
      rowId: id,
      action,
      outcome: 'rejected',
      status: current.status,
      fingerprint,
      version: current.version,
    })
  }

  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...current,
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
    version: current.version + 1,
  }
  if (hold.sourceRef) {
    updated.sourceRef = hold.sourceRef
  }
  const next = [...rows]
  next[index] = updated
  // 乐观锁：另一个页签若已抢先改动该记录，这里会失败并返回拒绝，而不是覆盖它的结果。
  const committed = commitRows(key, next, current.version, id)
  if (!committed) {
    return persistReceipt({
      ok: false,
      message: `${meta.entity}已被其他工作台修改，请刷新后重试`,
      module: key,
      rowId: id,
      action,
      outcome: 'rejected',
      status: current.status,
      fingerprint,
      version: current.version,
    })
  }

  return persistReceipt({
    ok: true,
    message: `${meta.entity}已${action}，当前状态「${target}」`,
    module: key,
    rowId: id,
    action,
    outcome: 'accepted',
    status: target,
    fingerprint,
    version: updated.version,
    sourceRef: hold.sourceRef,
  })
}

type ReceiptInput = {
  ok: boolean
  message: string
  module: string
  rowId: number
  action: string
  outcome: 'accepted' | 'rejected'
  status: string
  fingerprint: string
  version: number
  sourceRef?: SourceRef
}

function persistReceipt(input: ReceiptInput): ActionResult {
  const receipt: ActionReceipt = {
    id: nextReceiptId(),
    module: input.module,
    rowId: input.rowId,
    action: input.action,
    outcome: input.outcome,
    status: input.status,
    message: input.message,
    fingerprint: input.fingerprint,
    version: input.version,
    sourceRef: input.sourceRef,
    createdAt: new Date().toISOString(),
  }
  appendReceipt(receipt)
  return { ok: input.ok, message: input.message, receipt }
}

/** 查询某条记录的全部受理/拒绝回执，重开页面也能顺原编号找回结论。 */
export function receiptsForRow(key: string, id: number): ActionReceipt[] {
  return listReceipts().filter(
    (receipt) => receipt.module === key && Number(receipt.rowId) === Number(id),
  )
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}


export function getOverview() {
  const all = allRows()
  const segments = all['segment'] || []
  const findings = all['finding'] || []
  const repairs = all['repair'] || []
  const pendingFindings = findings.filter(f => f.pending).length
  const pendingRepairs = repairs.filter(r => r.pending).length
  return {
    totalSegments: segments.length,
    confirmedSegments: segments.filter(s => s.status === '已确认').length,
    pendingFindings,
    pendingRepairs,
  }
}
