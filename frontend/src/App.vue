<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">管线巡检台</h1>
      <nav class="nav-list">
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
    </aside>
    <main class="app-main">
      <header class="app-head">
        <span class="head-desc">巡检班组沿管线路线记录隐患点，按区段核对巡检完成状态。</span>
      </header>
      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
const navItems = [{ label: "运营概览", path: "/" }, { label: "管线区段", path: "/segment" }, { label: "巡检路线", path: "/patrol" }, { label: "隐患记录", path: "/finding" }, { label: "泄漏检测", path: "/leak" }, { label: "压力记录", path: "/pressure" }, { label: "腐蚀评估", path: "/corrosion" }, { label: "维修登记", path: "/repair" }, { label: "阴极保护", path: "/cathodic" }, { label: "阀门台账", path: "/valve" }, { label: "标志桩", path: "/marker" }, { label: "穿越记录", path: "/crossing" }, { label: "廊道巡查", path: "/rightofway" }, { label: "涂层检测", path: "/coating" }, { label: "清管记录", path: "/pigging" }, { label: "应急演练", path: "/drill" }, { label: "作业许可", path: "/permit" }, { label: "承包商日志", path: "/contractor" }, { label: "班组交接", path: "/turnover" }]
</script>
