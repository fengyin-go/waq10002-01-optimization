import type { EntryRow } from '@/data/types'

// 统一的状态机规则：共享页面不写业务判断，能不能动作在这里一次说清。
// 草稿   -> 提交确认 -> 待确认；草稿也可直接执行确认类动作
// 待确认 -> 确认类动作 -> 已确认；待确认可撤回
// 已确认 -> 撤回 -> 已撤回
// 已撤回是终态，重开仍显示撤回，不再接受任何动作
const CONFIRM_ACTIONS = new Set(['确认记录', '上报隐患', '上报侵占', '下达维修'])
const WITHDRAW_ACTION = '撤回记录'
const SUBMIT_ACTION = '提交确认'

export type TransitionCheck = { ok: boolean; reason?: string }

export function canTransition(status: string, action: string): TransitionCheck {
  if (action === SUBMIT_ACTION) {
    return status === '草稿'
      ? { ok: true }
      : { ok: false, reason: `当前状态「${status}」不能提交确认` }
  }
  if (CONFIRM_ACTIONS.has(action)) {
    return status === '草稿' || status === '待确认'
      ? { ok: true }
      : { ok: false, reason: `当前状态「${status}」不能${action}` }
  }
  if (action === WITHDRAW_ACTION) {
    return status === '待确认' || status === '已确认'
      ? { ok: true }
      : { ok: false, reason: `当前状态「${status}」不能撤回` }
  }
  return { ok: false, reason: `未登记的动作「${action}」` }
}

/**
 * 幂等指纹：同一次办理（模块+记录+动作+依据版本+依据状态+业务编号）重放，
 * 必须命中同一张受理/拒绝回执，不能产生第二条维修或第二次受理。
 */
export function buildFingerprint(module: string, row: EntryRow, action: string): string {
  return [
    module,
    row.id,
    action,
    row.version,
    row.status,
    String(row['登记编号'] ?? ''),
  ].join('|')
}
