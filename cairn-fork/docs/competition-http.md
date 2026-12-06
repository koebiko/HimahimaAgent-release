# 比赛 HTTP API 适配与冒烟

适用于本项目的 `mc-agent-api` v1.3.x。Cairn 原版的 `npm start` 仍然直接连接 Minecraft；本入口通过比赛 HTTP API 控制该 API 所属的 bot。

数据链路：比赛 API 观察 → Cairn 状态快照 → 原版 `advisor/planner.js` → 原版技能 schema 校验和 `plan_guard.js` → HTTP 技能执行 → 状态复查。

## 本地运行

需要 Node.js 22+，先在 Cairn 目录执行 `npm.cmd ci`。以下 PowerShell 命令从项目根目录执行；前两个服务窗口保持运行：

```powershell
./local-test/start-server.ps1
./local-test/start-api.ps1
```

在第三个窗口运行：

```powershell
Set-Location ./cairn-fork
npm.cmd run test:competition
npm.cmd run competition:smoke -- --local-config
npm.cmd run competition:smoke -- --local-config --cloud
```

Windows 使用 `npm.cmd` 可确保 `--local-config` 等参数传入脚本。两轮冒烟分别是固定规划响应和真实模型响应，都经过原版 Cairn planner 与真实 HTTP 执行链路；固定响应轮不调用模型服务。

`--local-config` 从被忽略的 `../mc-agent-api/config.json` 读取本地离线口令和允许的用户名，只允许配置端口匹配的 `127.0.0.1` API。它不会绕过认证，也不修改白名单。

云端模式复用 `.env` 的 `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`。Base URL 可以指向兼容 OpenAI Chat Completions 的自有网关。模型服务必须支持非流式 `POST /chat/completions` 并返回 `choices[0].message.content` 字符串；脚本不强制 `response_format` 扩展，仍由 Cairn 严格校验响应 JSON。可选 `DEEPSEEK_REASONING_EFFORT`（none|minimal|low|medium|high）会作为 `reasoning_effort` 随请求发送，不设置则用服务端默认；是否生效取决于网关/后端，可能报错也可能静默忽略。2026-11-14 实测：`qoder-cn/dfmodel` 对所有思考控制参数静默忽略（reasoning_tokens 恒在）；`deepseek-flash`（模型 ID 不带 `qoder-cn/` 前缀）支持 `reasoning_effort`：none → reasoning_tokens=0，low → 减少但仍思考，不设置则默认思考。测试配置现为 `DEEPSEEK_MODEL=deepseek-flash` + `DEEPSEEK_REASONING_EFFORT=none`。网关或模型变更后需重新实测确认。

远端 API 使用 `.env` 的 `MC_AGENT_URL`（包含 `/api/v1`）、`MC_AGENT_USERNAME`、`MC_AGENT_PASSWORD`，运行时去掉 `--local-config`。`MC_HOST`、`MC_PORT`、`MC_AUTH` 是原版直连模式参数，不决定这个 HTTP 入口的连接目标。

## 验收与资源边界

一次冒烟依次验证：登录、等待 `ready`、状态/背包/敌对实体/暴露方块查询、已完成进度查询、潜行及恢复、规划、移动到一个预先检查的相邻地面格、再次观察、返回原地面格中心、登出。候选地面必须是已知实心地面且脚部与头部可通行；没有候选即失败，不进行管理员造景。测试不要求采掘或合成，也不使用 RCON。

每次云端冒烟最多 **1 次模型请求**，SDK 重试关闭，单次超时 30 秒，输出上限 512 tokens。模型响应不合法时该轮失败，不自动付费修复。HTTP 请求默认超时 15 秒，动作不会自动重发；服务端移动超时 10 秒，就绪等待 60 秒。脚本没有单独的全流程墙钟超时，执行由上述各阶段与有限步骤约束。

`reports/competition-smoke/<UTC时间>-<fixture或cloud>/report.json` 保存成功或失败阶段、检查结果、状态、步骤、tokens/延迟、源码 SHA-256 与仓库提交号；目录已被 Git 忽略。密码、Bearer token、模型密钥和模型服务 URL 不写入报告。Cairn 原有费用字段按其配置/默认 DeepSeek 单价估算，**不代表自有 API 的真实账单**。

结束本地服务时，在 Minecraft 控制台输入 `stop`，在 API 窗口按 Ctrl+C。

## 当前适配范围

| Cairn 技能 | HTTP 映射与限制 |
|---|---|
| `observe` | `status`、`inventory`、`get_entities`、`find_blocks` 的紧凑快照 |
| `goto` | 显式坐标或按方块、实体名发现目标，再调用 `move_to` |
| `collect` | 暴露方块发现、工具等级检查、目标高度约束、实际方块及物品变化；不挖脚下支撑或拆除唯一虚空地板；日志目标有界清理相连树干 |
| `craft` | Cairn 的 `count` 是**配方执行次数**，比赛 API 是**产物数量**；逐次请求 API `count:1`，核对实际产物增量 |
| `equip` | `destination` → API `slot` |
| `place` | `block` → API `item`，可选显式 `pos` |
| `deposit` | 寻找容器或组合技能锁定指定箱子，通过 `window/act` 存入并核对背包与箱内变化 |
| `consume` / `flee` | 使用食物或明确许可的药水，核对实际效果；依据显式威胁或最近敌人撤离 |
| `smelt` | 锁定空炉具、投料与燃料、等待、取出，核对产物；已有炉具和携带炉具部署路径分别处理 |
| `fish_until` / `fish_and_deposit` | 检查岸边、钓竿和可见水域，等待真实钓获并可存入指定箱子 |
| `mine_until` / `mine_and_return` | 检查工具等级、开采暴露矿石、核对真实掉落，并预留返程存放时间 |
| `mine_with_progression` | 复用原版材料/工具规划，组合采集、合成、工作站、冶炼和目标开采；当前为暴露资源的橡木准备路径 |
| `excavate_shaft` | 挖掘前扫描液体、重力方块和支撑，阶梯下行并保存逃生轨迹，可原路返回 |
| `build_from_schematic` | 复用原版蓝图解析和材料规划，仅 dry-run，检查真实目标及相邻方块 |
| 运行时专用 3 项 | 工作站部署/仅回收本会话放置的工作站、掉落物拾取恢复、登出；不向模型开放 |

执行前检查整份计划是否属于已支持技能，并用新快照做激活校验。每个技能和重复采集/合成的内部步骤前重新检查状态；部分完成且被中断的动作不会被记为完成。死亡、未就绪、已有动作、过期计划及已观测到的危险会阻止继续执行。

`ready=true` 可能早于物理状态稳定。观察到离地状态时，执行边界最多等待约 2 秒并重新读取快照；持续离地仍被原版 guard 拒绝，不会跳过拦截。等待上限不包含已在进行的单次观察 HTTP 请求。

代码现在包含原版 17 种模型技能和 3 种运行时技能的 HTTP 处理路径。**处理器存在不等于每个分支已验证或与原版行为完全等价**；验证状态以受控真服场景报告为准。

运行时会在动作期间轮询状态并在观察到受伤、危险或死亡时中断；`CompetitionAgent` 提供进食、撤离、保守登出、重生后的恢复和有限失败重规划。这是轮询驱动的实现，不能声称具备原版每 tick 反射、战斗控制或全部长程生存策略的等价性。

可运行有请求次数和时间限制的目标任务：

```powershell
npm.cmd run competition:run -- --local-config --goal "采集两块橡木并合成木板" --max-model-calls 3 --timeout-seconds 360
```

模型请求失败、技能失败或计划结束都会保留报告并登出。`plan_completed` 表示生成的技能队列执行完毕，自然语言目标是否真正完成仍应由任务后置条件判定。

独立测试服与初始状态的验证方法见 [技能场景测试](competition-skill-tests.md)。
