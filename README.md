# 管线巡检台

巡检班组沿管线路线记录隐患点，按区段核对巡检完成状态。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

### 持久化与并发模型

- 数据按模块分桶存放（`pipeline-patrol:entry:<模块>`），动作只写自己这一桶。
  上报隐患不再序列化全部区段，因此工作台载入 26000 条区段也不影响上报耗时；
  旧版单 key（`pipeline-patrol:entries`）首次打开时自动迁移到分桶结构。
- 每条记录带 `version` 乐观锁，动作提交走 `commitRows` 比对版本：
  另一个页签抢先改动时本页拿到拒绝回执，而不是用旧缓存把对方的结果覆盖回草稿。
- 跨页签通过 `storage` 事件同步缓存（`subscribeStore`），两个工作台分屏办理时各页显示一致。
- 每次动作（受理或拒绝）都落一张动作回执 `ActionReceipt`（`pipeline-patrol:receipts`），
  同一记录同一动作的重复办理命中既有回执，不产生第二条维修；刷新后可顺原编号找回唯一结论。
- 状态机规则集中在 `src/domain/flow.ts`，已撤回是终态；维修下达时显式绑定所受理的隐患
  （`sourceRef`），同桩号多条隐患不会串号。
- 动作点击的同步部分只入队，真正落盘让出一个宏任务后执行，区段再多也不推迟下一次计时器回调。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 管线区段 | `segment` | 管线区段 | 区段编号、起点桩号、终点桩号 |
| 巡检路线 | `patrol` | 巡检路线 | 路线名称、覆盖区段、巡检频次 |
| 隐患记录 | `finding` | 隐患记录 | 隐患类型、发现时刻、所在桩号 |
| 泄漏检测 | `leak` | 泄漏检测 | 检测方式、浓度读数、检测时刻 |
| 压力记录 | `pressure` | 压力记录 | 压力数值、记录桩号、记录时刻 |
| 腐蚀评估 | `corrosion` | 腐蚀评估 | 评估位置、腐蚀等级、检测方法 |
| 维修登记 | `repair` | 维修登记 | 维修编号、维修内容、下达时刻 |
| 阴极保护 | `cathodic` | 阴极保护 | 保护点位、电位读数、测量时刻 |
| 阀门台账 | `valve` | 阀门台账 | 阀门编号、开关状态、所在桩号 |
| 标志桩 | `marker` | 标志桩 | 桩号名称、桩体类型、埋设位置 |
| 穿越记录 | `crossing` | 穿越记录 | 穿越类型、穿越位置、防护措施 |
| 廊道巡查 | `rightofway` | 廊道巡查 | 巡查段落、侵占类型、发现时刻 |
| 涂层检测 | `coating` | 涂层检测 | 检测段落、涂层类型、破损程度 |
| 清管记录 | `pigging` | 清管记录 | 清管器编号、收发站名称、运行时刻 |
| 应急演练 | `drill` | 应急演练 | 演练主题、参与班组、演练日期 |
| 作业许可 | `permit` | 作业许可 | 许可编号、作业内容、有效期至 |
| 承包商日志 | `contractor` | 承包商日志 | 承包商名称、工作内容、施工日期 |
| 班组交接 | `turnover` | 班组交接 | 交班人员、接班人员、交接地点 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `pipeline-patrol:entries` 这一项，或调用 `resetModule(模块)`。
