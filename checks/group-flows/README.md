# 整组交换真实浏览验收证据

本目录保存 `npm run accept:groups`（`node festival.js groups`）最近一次在环境内
Chromium 1194 上采集的两组真实浏览器流程结果：

- `acceptance-report.json`：完整证据（每项断言、预览/组发布的浏览器 Resource Timing
  与传输字节、服务端请求日志与耗时、SSE 计数、观众 DOM 原子性探针、重启+重连恢复）。
- `acceptance-summary.txt`：可读结论。

复现：

```sh
npm run build            # 生成 dist/split
npm run accept:groups    # 构建 dist/group-split 并运行两组流程，报告写入 reports/<uuid>/
# 合并产物同样验收：
node festival.js groups --mode full --directory dist/group-full --output reports/group-full
npm test                 # tests/group.test.js 会在临时构建上再次运行这两组浏览器流程
```

两组流程（定义见 `../groups.js` 的 `GROUP_FLOWS`）：

1. `swap-ok`（可以互换）：`tools` 抽纱工具演示（演示庭院 10:30–11:06，60 人）与
   `curator` 交流展导览（交流展厅 09:30–10:12，45 人）互换场馆并交换时段。
   对当前基线分别单移任一场次都会 422（与对方时段冲突）；整组最终安排通过容量与
   同馆冲突校验，只产生版本 2 的一条 `group` 事件。观众计划 `curator + hands`
   按新位置时间重判为重叠；探针证明公开页无取消闪现、无半组帧；同存档重启后新页面
   与 SSE `after=1` 均取回同一组安排和缘由。
2. `swap-capacity`（因容量不允许互换）：`hands` 抽纱刺绣现场实操（竞赛大厅，130 人）
   与 `patterns` 传统纹样分享（交流展厅）互换场馆；`hands` 进入容量 80 的交流展厅，
   预览与提交均被容量项拒绝（422，`issues[0].code=capacity`、`id=hands`）。
   服务端版本保持 1，观众页零 DOM 更新、零组通知，且只有场务/观众首屏各一次
   `/api/program`，失败不触发任何无关重载。
