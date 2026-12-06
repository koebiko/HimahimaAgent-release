# 三局并行运行

```powershell
node --v8-pool-size=1 benchmarks/minecraft/cli.js --live --observer --agents task-engine --tasks 07_iron_pickaxe --repeats 3 --concurrency 3 --config benchmarks/minecraft/config.task-engine.replan.local.json
```

配置必须保留明确的 `taskEngineVersion` 和任务要求。`--plan --concurrency 3` 可查看组合；计划中的 `maxTaskWallMs` 仍是任务预算之和，不是并行批次耗时。

| 运行位置 | MC | RCON | API |
|---|---:|---:|---:|
| 1 | 25566 | 25576 | 18901 |
| 2 | 25567 | 25577 | 18902 |
| 3 | 25568 | 25578 | 18903 |

在 MC 多人游戏中保存 `127.0.0.1:25566`、`:25567`、`:25568`。每个位置承接新测试时，联机列表介绍随该局启动更新；两行介绍包含任务、控制器、轮次、时间预算，以及适用的场景变体和种子。介绍是每局固定概要，未显示实时倒计时。使用 `--observer` 时允许三名观察者并默认旁观模式。

远端部署可另开 SSH 转发：

```sh
ssh -N -L 25566:127.0.0.1:25566 -L 25567:127.0.0.1:25567 -L 25568:127.0.0.1:25568 linux-worker.example.invalid
```

已有对应转发时复用即可。所有服务仍只监听 loopback；无需转发 RCON 或 API。

## 模型请求

每个批次启动一个带随机认证令牌的 loopback HTTP 队列，三个 worker 共用。最多向上游发送一个请求，按到达顺序服务。支持 loopback HTTP 推理服务和 HTTPS 提供商，不跟随上游重定向；当前仅支持非流式响应。

- 任务引擎 v2 和 api-model 获得许可后重新观察、构造模型输入，等待不消耗模型调用次数。
- 旧版任务引擎和 Cairn 的传输也经过队列，但它们提前构造的输入可能早于等待结束，比较结果时须记录控制器版本。
- 等待计入本局任务时间。请求发出后使用原有请求超时，并受到本局截止时间限制。
- 客户端超时或取消后，队列继续等待上游响应完整结束，再放行下一请求。若上游连接断开或 120 秒内仍无法确认完成，该批次不再放行请求；这种情况需检查推理服务后再开始新批次。
- 此队列只协调本批次。其他程序直接访问模型服务仍可能造成服务端等待。

`model-io.jsonl.gz` 包含 `model_queue_wait`、`model_queue_acquired`、`model_queue_cancelled`、`model_queue_completion`，记录等待时间 `queueWaitMs` 和上游往返耗时 `upstreamMs`。后者包含上游内部等待与网络时间，不等同于纯生成时间。`summary.json` 汇总队列完成数、等待时间及异常状态。

## 队列与清理

```sh
node --v8-pool-size=1 benchmarks/minecraft/queue.js benchmarks/minecraft/runtime/test-queue.json run --concurrency 3
```

持久队列直接使用同一个批次调度器，不再为每项创建独立 CLI 调度器，所以并发数不会相乘。队列依然核对源代码、环境和配置摘要；修改后继续旧队列需沿用原有 `resume` 流程，运行中的记录不自动重试。

每局独立保存报告和轨迹；调度器串行更新汇总和队列状态。普通失败或超时在清理成功后继续；清理失败或模型队列异常会停止派发并取消其他局，等待收尾后才释放批次资源锁。取消时也会等已发出的模型请求结束。
