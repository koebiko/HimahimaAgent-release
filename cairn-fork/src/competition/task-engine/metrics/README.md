# T7 运行观测与有界校准

`createRunMetrics` 记录 prepare/observe/execute/processing_wait/model/recovery/cleanup。
开始/结束必须引用同一 id；未结束样本保留 pending，失败与超时保留 outcome。
成功样本的 median 在偶数样本时取中间两项均值，p95 使用 nearest-rank；样本少时仅是该样本集统计，不是总体性能保证。
输入长度分组边界由版本化 policy 注入；源码不内置未经测量的模型延迟阈值。

`classifyFailure` 优先保留基础设施/代码/观察/安全等类别。deadline 在有真实进展时
只标记 budget_candidate，不能据此自动提高时限；加工等待和无进展分别记录。

`forecastSerialJobs` 要求每项显式给 task/setup/cleanup 上限与模型调用上限，输出串行
配置总上界。它不是实测耗时、费用估计或启动授权。推理资源与费用需要按实际模型另行预测。

离线工具：

```powershell
node cairn-fork/scripts/task-engine-metrics.js forecast jobs.json
node cairn-fork/scripts/task-engine-metrics.js summarize measurement-events.json metrics.json
```

forecast 输入 `{jobs:[{id,taskBudgetMs,setupBudgetMs,cleanupBudgetMs,maxModelCalls}]}`。
summarize 输入 `{provenance,policy,events:[{type:'phase_start'|'phase_end'|'failure',atMs,...}]}`，
phase_start 为 id/phase/inputTokens，phase_end 为 id/outcome，failure 为 category/code/
progressObserved/processingObserved。工具只读本地文件，不读取密钥、不请求模型或游戏；
输出文件存在时拒绝覆盖，保留先前测量。不同阶段可嵌套，不能把阶段时长之和冒充总墙钟。

真实校准须以当前代码、模型/template、输入策略和场景为单位；分别保存预测、原始记录、
实际结果和修订配置。新 controller 的真服与模型校准未运行前，不得声称本模块已完成实测校准。
