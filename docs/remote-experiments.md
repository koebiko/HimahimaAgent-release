# 用一个文件启动远端实验组

一条命令推送当前已提交版本、在 Linux 测试机准备独立目录，并使用现有 harness 执行文件内的实验：

```powershell
node tools/remote-run.mjs run --spec experiments/iron-pickaxe-10-seeds.json
```

需要本地 Git、Node.js 22+ 和 OpenSSH；远端需要 Bash、Git、Node.js 22+、npm，以及原本已能运行 harness 的 Java、模型服务和世界母版。远端必须能读取 Git 仓库及子模块。部署不负责启动模型服务或下载 Java/母版，也不改动旧实验目录。

本地发布版的任务预览可直接使用。远端 harness 部署需要在部署用的私有工作副本中配置可访问的游戏 API 依赖，并准备远端服务、模型和配置。

## 首次配置

1. 将 `tools/remote.example.json` 复制为忽略的 `tools/remote.local.json`，设置 SSH 主机、远端实验根目录和 profiles 文件路径。例如：

   ```json
   {
     "host": "linux-worker.example.invalid",
     "root": "/srv/minecraft-experiments",
     "profiles": "/srv/minecraft-config/profiles.json",
     "remote": "origin",
     "envFile": "/srv/minecraft-secrets/cairn.env"
   }
   ```

   `remote` 是本地 Git remote 名称；默认 origin。可选 `repository` 指定远端克隆使用的同一仓库地址，例如测试机使用 SSH 地址而本地使用 HTTPS。`envFile` 是测试机上已有的 `.env`；部署时复制进新 checkout 的 `cairn-fork/.env`，权限为 600。密钥内容不经过本地配置或实验文件传输。所有远端路径都使用绝对路径。`python` 可指定远端模型虚拟环境的 Python 解释器，例如 `/srv/minecraft-venv/bin/python`。省略时使用远端 PATH 中的 `python3`。

   测试机无法读取主仓库时，可把 `repository` 设为远端绝对路径（以 `.bundle` 结尾）。启动程序会将当前主仓库提交打包并发布到远端实验根目录的 `sources/<提交 SHA>.bundle`，本次请求使用新路径，不读取或覆盖配置中的旧 bundle。使用 bundle 的部署允许分离 HEAD，无需配置可推送的 Git remote。Harness 启动时也会自动发布主仓库记录的 `mc-agent-api` 子模块提交，并替换本次请求中的同名 `submoduleRepositories` 映射。其他子模块仍可通过该配置映射到远端本地仓库或 bundle。

2. 在远端创建 profiles 文件，格式参见 `benchmarks/minecraft/profiles.example.json`：

   ```json
   {
     "profiles": {
       "qwen3-14b": "/srv/minecraft-config/task-engine-qwen3-14b.json",
       "mixed-qwen3-14b": "/srv/minecraft-config/mixed-qwen3-14b.json"
     }
   }
   ```

   每个名称引用一份**已有 harness 配置**。相对配置文件路径按 profiles 所在目录解析；配置中的 `java`、`serverJar`、`templateDirectory`（或该任务的 `taskTemplates` 替代项）必须是远端绝对路径。不要让配置指向此前会被覆盖的实验目录。

   `task-engine` 配置需要显式 `taskEngineVersion`、任务对应的 `taskEngineGoals`、`taskEngineLimits`、`maxModelCalls`；v2 还需要 `taskEngineRunBudget.maxAttempts`。这些规则与原 harness 相同。`actionInterface` 仅适用于 api-model，不能把带 `actionInterface: mixed` 的配置直接用于 task-engine。

   profile 名称只是配置文件别名，模型连接仍按现有 worker 读取同一份 Cairn `.env`；名称本身不会切换模型。不同模型若需要不同 `.env`，首版应分别启动实验组。

3. 将程序、实验文件和改动提交到本地仓库。入口要求源码和子模块工作区干净；不会自动提交、强推、合并或丢弃改动。

## 编写实验组

完整十局示例：[`experiments/iron-pickaxe-10-seeds.json`](../experiments/iron-pickaxe-10-seeds.json)。下面表示两个自然种子铁镐实验和一个固定工坊实验：

```json
{
  "schema": 1,
  "name": "iron-and-workshop",
  "defaults": {
    "task": "07_iron_pickaxe",
    "agent": "task-engine",
    "profile": "qwen3-14b",
    "timeoutMs": 600000
  },
  "execution": { "concurrency": 1, "onFailure": "continue" },
  "experiments": [
    { "id": "seed-01", "seed": "1001" },
    { "id": "seed-02", "seed": "1002" },
    { "id": "workshop", "task": "13_workshop" }
  ]
}
```

`defaults` 按字段提供默认值，每项覆盖同名字段。id 必须唯一，只能使用字母、数字、点、横线和下划线，首字符为字母或数字。

| 字段 | 含义 |
| --- | --- |
| `task` | 现有 harness 任务 ID，例如 `07_iron_pickaxe`、`13_workshop` |
| `agent` | `task-engine`、`cairn`、`api-model` 或 `script` |
| `profile` | 远端 profiles 中的配置名称，必填 |
| `seed` | 字符串形式的有符号 64 位整数；不能写成 JSON 数字 |
| `scenarioVariant` | 显式场景变体；填写 seed 时自动为 `natural_seed` |
| `instance` | `default` 或 `mirror`；默认 default，自然种子只允许 default |
| `timeoutMs` | 本项任务时限，省略时使用原任务预算；不包含额外部署和清理耗时 |
| `worldTime` | 世界初始时间（0–23999，Minecraft tick），默认 6000；13000 为夜晚开始 |
| `repeat` | 结果中标记的轮次索引，从 0 开始；不是重复次数。要多次运行应添加不同 id 的实验项 |
| `actionInterface` | api-model 专用的 `raw`、`skills` 或 `mixed` |

自然种子模式目前只支持 `07_iron_pickaxe` 的 task-engine/cairn。每局重新生成自然世界，不放置固定铁矿、树木或设施。没有 seed 的项使用原任务母版场景；profile 内的 worldSeed 和场景变体不会隐式改变实验文件定义的起点。不支持的种子/任务/agent 组合在本地推送前拒绝。

`concurrency` 为 1–3，默认 1；并行游戏仍共享已有串行模型队列。实验组保留 profile 的 `maxModelCalls` 上限，沿用现有 task-engine 的取消逐问题重规划次数上限规则。

`execution.observerMode: true` 为每局开放 4 个位置。智能体使用生存模式，其他玩家首次加入时使用旁观者模式。串行实验使用远端回环地址 `127.0.0.1:25566`。

[`experiments/iron-expedition-4-random.json`](../experiments/iron-expedition-4-random.json) 串行运行四个随机自然种子。独立任务 `iron_expedition` 使用 v2 和 TinyJev，做齐铁镐与铁剑、穿戴四件铁甲并回到记录的地表入口才通过。

### 异步 4B 与 TinyJev

`experiments/async-4b-jev-iron-pickaxe.json` 覆盖自然种子、岸边折返、浅水停滞和陆地搜尽。`localSkillController: "tinyjev"` 选用异步控制器。远端 profile 仍提供 harness 配置，要求 `taskEngineVersion: "v2"`、`modelBilling: "local"` 和大于零的 `maxModelCalls`。该实验组串行运行，runner 在同一个 GPU 租约内启动游戏和模型服务。

默认从 `~/mc-models/Qwen3.5-4B` 和 `~/mc-models/TinyJev-AnkitAI-0.6B` 加载。任务与导航默认共享一份 TinyJev 权重。分别设置 `MC_JEV_TASK_MODEL_DIR` 和 `MC_JEV_NAV_MODEL_DIR` 可挂载两份权重。`MC_4B_YIELD_FOR_JEV=1` 启用生成步间让出。

TinyJev 实验的 4B 请求直接连本地模型网关。请求断开时，网关取消生成并在推理退出后释放规划槽。普通 provider 继续由 benchmark 模型队列串行调度，直到读取完在途响应才释放槽。

主线可通过 `benchmarks/minecraft/src/task-engine-agent.js` 的 `runTaskEngineMainline({ stage, client, scope, budget, model, jev })` 调用。省略 `stage` 会依次执行整条路线。阶段 ID 依次为 `iron_pickaxe`、`nether_kit`、`enter_nether`、`fortress`、`pearls`、`stronghold` 和 `enter_end`。当前远端实验组只配置铁镐任务。远端 runner 从源码提交读取子模块 pin，当前使用带 `npm ci` 锁文件的 `mc-agent-api` 1.3.16（`2aa4b6d`）。Jev 的 HTTP 回执在 `tinyjev_response` 记录中保留状态、请求 lane 和 role，以及 `plannerPhase` 与 `plannerConcurrent`。

`2aa4b6d` 在上游 1.3.16 源码上加入锁文件。启动前本地子模块必须包含待部署主仓库所记录的提交；部署程序按该提交打包，不使用子模块分支的最新提交。浅克隆会附带浅边界，由远端还原后检出同一提交。

源码提交且工作区干净后启动实验组。

```powershell
node tools/remote-run.mjs run --spec experiments/async-4b-jev-iron-pickaxe.json
```

`onFailure` 默认为 continue：任务失败且清理完成时继续。stop 会停止派发新项，已在运行的项会收到取消信号并清理。无论哪种策略，不能确认资源清理时均暂停整组。

## 查看计划、启动与查询

```powershell
# 只校验并展开实验，不推送、不启动游戏或模型
node benchmarks/minecraft/experiments.js plan --spec experiments/iron-pickaxe-10-seeds.json

# 指定另一份本地连接配置
node tools/remote-run.mjs run --spec experiments/iron-pickaxe-10-seeds.json --remote-config tools/remote.local.json

# 等待最终结果
node tools/remote-run.mjs run --spec experiments/iron-pickaxe-10-seeds.json --wait

# 使用启动结果中的 id 查询或继续尚未完成的项
node tools/remote-run.mjs status --run <id>
node tools/remote-run.mjs resume --run <id>

# 显式启动一组全新重复实验
node tools/remote-run.mjs run --spec experiments/iron-pickaxe-10-seeds.json --rerun
```

同一提交和展开后的实验配置生成相同 id；重复调用返回已有运行，不会再开十局。SSH 返回丢失后可用相同命令查询已有请求；`--rerun` 才会创建新 id。profiles 的远端内容在实际初始化时展开、快照并保存摘要；更改远端 profile 后需要新运行，不会改变旧组的续跑配置。

部署按完整提交 SHA 检出，子模块使用该提交记录的版本，依赖通过 `npm ci` 安装。源码、状态和日志分别保存，后台进程脱离 SSH 会话运行。部署及任务失败都能在 status 中查询。组内状态按项原子写入，并关联 harness 原始压缩报告。完整状态含配置快照，仅在远端以权限 600 保存；status 只返回进度和结果摘要。

## 恢复边界

正常停止或某局清理失败后，resume 会重新检查资源，仅继续 pending 项。已保存失败 verdict 的实验不会隐式重跑，blocked 项在资源释放后作为已完成失败处理。

局内存档：task-engine 异步（tinyjev）路径按 harness 配置的 `checkpointIntervalMs`（默认 300000ms）在静止边界拍下「世界归档 + agent checkpoint」成对存档，优雅停止时再拍一份终档；存档位于 `artifacts/checkpoints/<runId>/`，清理时每局保留最新两份 manifest。世界归档内容寻址、也被报告 restoreRecipe 引用，不随清理删除。

同一远端 root 内一次只接纳一组实验；另一组占用时返回 busy 和占用组的 id。等资源释放后，对 busy 请求使用 resume 即可开始首次部署。SSH 返回丢失时，错误信息会附运行 id，先查询该 id，尤其不要直接重复带 `--rerun` 的启动命令。

进程被强杀时，协调锁记录的进程已退出则会回收锁；进程身份不明确时保留锁。若中断项已记录 checkpoint（局内周期存档或优雅停止终档），resume 会校验提交一致后从最新存档对自动恢复世界与 agent 状态、按已耗预算续跑；没有 checkpoint 的 running 项仍拒绝自动恢复，需先确认原进程及其 Java/API/worker 子进程全部退出、端口和资源锁已释放，再人工核对报告及状态，不要仅删除锁后直接重跑。旧请求的部署失败保留原错误，使用 `--rerun` 启动新请求。

首版没有自动定时调度、失败试验自动重跑或任意 shell 实验命令。实验任务的成败始终由现有 harness 判定。
