/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  /** 乐观锁版本：每次写入 +1，跨页签并发写入时用来识别过期数据。 */
  version: number
  /** 维修等下游记录实际绑定的上游记录（避免同桩号串号）。 */
  sourceRef?: SourceRef
  [field: string]: string | number | boolean | SourceRef | undefined
}

/** 种子数据还没有版本号，首次读入时由持久化层补 version=1。 */
export type SeedEntryRow = Omit<EntryRow, 'version' | 'sourceRef'>

/** 一条下游记录实际受理的上游事项快照。 */
export type SourceRef = {
  module: string
  id: number
  businessKey: string
  pile: string
}

/**
 * 动作受理回执：动作一旦真正进入办理（无论受理还是拒绝）都落一张回执。
 * 同一次办理（模块+记录+动作+依据版本+依据快照）只产生同一张回执，可重复查询。
 */
export type ActionReceipt = {
  id: number
  module: string
  rowId: number
  action: string
  outcome: 'accepted' | 'rejected'
  status: string
  message: string
  /** 幂等指纹：同一次办理重放时命中同一张回执。 */
  fingerprint: string
  version: number
  sourceRef?: SourceRef
  createdAt: string
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: { action: string; source: string; match_field: string; source_status: string; message: string } | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
  /** 本次动作对应的受理/拒绝回执（动作类操作必有）。 */
  receipt?: ActionReceipt
  /** 命中了既有回执（重复提交），没有再次写入。 */
  idempotent?: boolean
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}
