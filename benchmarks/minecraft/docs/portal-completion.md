# 09/10 传送门与下界证据补齐

日期：2026-11-14。独占文件：`src/portal-observer.js`、`docs/portal-completion.md`。

本轮只实现观察器与说明，不启动游戏、不调用 `.env` 模型、不修改 `live.js` / `gateway.js` / `evaluator.js` / `catalog.json` / README，不修改 `cairn-fork` 或 `mc-agent-api`。主对话负责公共层集成和实地验收。

## 状态

| 题 | 代码状态 | 真服状态 | 说明 |
|---|---|---|---|
| 09_cast_portal | 已实现独立观察器 | 未验收 | 初始逐格基线、`interact` 浇筑、10 格门框读回、点火、跨维入口绑定 |
| 10_blaze_rods | 已实现独立观察器 | 未验收 | 真实要塞 manifest、访问读回、击杀、掉落/拾取配对、近战自动收集回退链 |

代码存在不等于模型通过。没有真实服务端读回时不会发出成功证据；确认不了时只记诊断。

## 1.21.11 原版数据核对

以下 JSON 直接从 `local-test/server/versions/1.21.11/server-1.21.11.jar` 读取：

- `advancement/story/enter_the_nether.json`：`changed_dimension`，`conditions.to=minecraft:the_nether`。
- `advancement/nether/find_fortress.json`：`location`，`player[].predicate.location.structures=minecraft:fortress`。
- `advancement/nether/obtain_blaze_rod.json`：`inventory_changed`，`items=minecraft:blaze_rod`，没有数量条件，不能推出 8 根。
- `advancement/adventure/use_lodestone.json`：`item_used_on_block` 使用 `location_check` + `match_tool`，说明该触发器是“物品对某方块使用”。
- `advancement/story/lava_bucket.json`：`inventory_changed` + `lava_bucket`，只能证明拿到过熔岩桶，不能证明浇筑。
- `loot_table/chests/nether_bridge.json`：没有 `blaze_rod` 条目；观察器仍不把任何箱子里的棒算作击杀掉落。
- `minecraft-data` 的 1.21.11 `nether_portal` 方块状态只有 `axis=x|z`；观察器从 6 个传送门方块的实际坐标推导平面，不靠单一属性。

## 公开 API 的真实响应

核对对象是 `mc-agent-api/src/session.js` 的实际代码，不是题面描述：

- `interact` 调用 `bot.activateBlock(block)`，默认方向 `(0,1,0)`，即目标方块顶面。水/熔岩会落在**点击方块上方**；火/传送门也出现在点击方块上方。
- `interact` 返回：
  - `block`：点击前方块名；
  - `before`：只有方块属性，**没有 `name`**；
  - `after: {name, properties}`；
  - 可选 `above: {before: 'air', after: 'water', properties}`，其中 `before`/`after` 是**字符串**，不是对象；
  - `changed`；可选 `used`（动作前后背包计数差）。
- 观察器用 `blockName()` 同时接受字符串和 `{name}` 对象，用 `result.block` 补 `before` 的方块名。不能假设 `result.before.name` 或 `result.above.after.name` 存在。
- `use_item` 对水桶、熔岩桶、打火石、火焰弹返回 `need_block_target`，要求改用 `interact`。原报告“`use_item` 可倒桶”是错误结论；观察器即使收到成功的 `use_item` 也只记诊断，不产生浇筑证据。
- `get_block` 只读机器人当前维度；进入下界后不能用它回读主世界门框。跨维度读回必须注入 RCON `execute in <dimension> if block ...` 或等价只读实现。
- `find_blocks` 以机器人位置为中心、半径上限 64、只返回暴露方块。它可用于初始边界扫描，但**不是逐格区域证明**。
- `get_entities` 每次最多返回 40 个附近实体；掉落物实体密集时可能漏看。
- `attack` 击杀后会自动 `collectDrops`，掉落物实体可能从未进入观察器的 `get_entities` 采样。10 因此保留“同响应服务端背包增量”回退链，详见下文。
- `shoot` 不会自动收集；远程击杀仍走掉落物实体路径。

## 模块接口

```js
import {
  createNetherObserver,
  createPortalObserver,
  createBlazeObserver,
  createCommandBlockReader,
  derivePortalSite,
  validateFortressManifest,
} from './portal-observer.js';
```

### 依赖注入

```js
const observer = createNetherObserver({
  taskId: '09_cast_portal',
  runId,
  player: 'Skill_Agent',
  elapsed,                    // 任务时钟毫秒；不要传墙钟
  budgetMs,
  scenario,                   // 09：buildScenario 结果
  site,                       // 或显式 {origin,bounds,dimension,lavaSource,netherLanding}
  fortress,                   // 10：manifest 或 {manifest,origin,bounds}
  manifest,                   // 10：也可单独传
  command,                    // async (text, signal) => RCON 响应字符串，只读
  readBlock,                  // async (pos,{dimension,probe,signal}) => {name,pos,dimension}
  call,                       // async (route,body,{signal,timeoutMs}) => 服务端 API 结果
  baselineProbe,              // 09：async (pos,{dimension,signal}) => 初始世界快照方块
  baseline,                   // 09：{source,digest,capturedAtMs,cells|blocks|probe}
  evidence: event => evidence.push(event),
  config: {},
});
```

`command`、`readBlock`、`call` 只用于读取。观察器不会放方块、放流体、点火、传送、刷怪或改背包。

### 基线快照

09 的 `castFromRun=true` 必须有**开跑前逐格世界快照**，不能只靠 `find_blocks` 的暴露方块扫描。`find_blocks` 看不到埋在地下的黑曜石，也不能证明某个未来门框格初始不是黑曜石。

主对话应在场景准备完成、玩家动作开始前，对工作世界做一次不可变快照或 region 备份，然后提供：

```js
baselineProbe: async (pos, { dimension }) => {
  // 从开跑前的世界快照/region 备份读取，而不是读当前 live 世界
  return { name: snapshotBlockAt(pos), source: 'server_world_snapshot' };
}
```

或一次性提供：

```js
baseline: {
  source: 'server_template_region',     // 或 server_world_snapshot / server_region_backup
  digest: '<region/snapshot hash>',
  capturedAtMs: 0,
  cells: { "4,101,4": "air", "5,101,4": "air" },
}
```

只有以下来源被 `castFromRun` 接受：

- `server_world_snapshot`
- `server_template_region`
- `server_region_backup`

未写 `source` 时默认是 `caller_probe`，不在白名单。运行时 live `get_block` 结果不能冒充初始快照。若来源不在白名单，或某个门框格没有快照记录，`baselineCovered=false`，不会发 `portal_frame` 成功事件。

注意：世界 hash 只应覆盖世界数据；Java bundle/libraries 缓存、`-DbundlerRepoDir` 依赖缓存不能混入世界 hash 或 region 证据。

### 生命周期

```js
await observer.initialize({ state: preparedSnapshot, signal });
observer.setBudget(budgetMs);
observer.noteReceipt({ route, body, result, ok, code, atMs });
await observer.observe({ state: snapshot, signal, force });
const verdict = await observer.finalize({ state: lastSnapshot, signal });
```

- `initialize` 在计时前建立基线。09 返回 `{ok,reasons,baseline}`；10 返回 `{ok,reasons,manifest}`。
- `noteReceipt` 必须在网关拿到服务端响应后调用，`body` 只做坐标/物品关联，`result` 是服务端响应。当前 `gateway.js` 的 `receipts` 只有 route/atMs/ok/code，主对话需要在 gateway 调用点把完整 `body`/`result` 传给观察器，不能从 `receipts` 反推。
- `observe` 每个驱动观察点调用，内部有最小采样间隔和单次读格预算。
- `finalize` 在截止前调用；超过 `budgetMs` 的事件丢弃，不作为迟到证据。
- `summary()` 返回基线、门框、动作、诊断和统计；`evidence` 只包含已发出的规范事件。

### 有界采样参数

| 键 | 默认 | 作用 |
|---|---:|---|
| `sampleIntervalMs` | 500 | 普通状态采样最小间隔 |
| `scanIntervalMs` | 1500 | `find_blocks` 扫描间隔，避免每 tick 大范围扫描 |
| `maxReadsPerSample` | 64 | 单次采样最多读格数，超出则下一轮续读 |
| `maxCandidates` | 12 | 单次候选门框上限 |
| `baselineRadius`/`scanRadius` | 64 | 有界扫描半径，受 API 上限约束 |
| `castActionRadius` | 16 | 浇筑动作与门框中心的最大关联距离 |
| `conversionRadius` | 8 | 门框每格到水/熔岩作用点的最大距离 |
| `entryRadius` | 3 | 进入前最后主世界位置与门框中心的最大距离 |
| `entryPlaneMargin` | 1.5 | 进入前位置到门框平面的最大法向距离 |
| `netherLinkRadius` | 16 | 下界落点与主世界门坐标/8 的最大水平距离 |
| `itemScanRadius`/`blazeScanRadius` | 48 | 10 的掉落物/烈焰人实体扫描半径 |
| `dropRadius` | 10 | 新掉落物实体与击杀位置的最大配对距离 |
| `pickupRadius` | 4 | 拾取时玩家与掉落物最后位置的最大距离 |
| `pickupRetryMs` | 5000 | 背包增量/击杀信号迟到时的有界重试窗口 |

## 09_cast_portal 证据链

### 初始基线

1. `initialize` 用一次 `find_blocks` 在起点半径 64 内扫描 `obsidian` 与 `nether_portal`，记录 `coverage:'bounded_exposed'`。这只是边界扫描，不是 3D 全量证明。
2. 每个候选门框的 10 个格子必须逐个从开跑前快照读取，且初始不是 `obsidian`、不是 `nether_portal`。这是 `baselineClean` 的唯一来源。
3. 门框格必须在初始扫描半径内，且初始扫描没有发现传送门。
4. 初始背包已有黑曜石、熔岩桶、钻石镐或下界合金镐，直接阻止成功事件。
5. 场景的熔岩源边界必须可用；缺失时 `lava_source_bounds_missing`。

### 浇筑动作

- 只接受 `interact` 路由的水桶/熔岩桶响应。
- 服务端响应必须显示桶被消耗（`used.water_bucket` / `used.lava_bucket`），并且 `above.after` 或后续有界读回显示对应流体/已转化黑曜石。
- 熔岩必须能追溯到受控熔岩源：先用空桶对 `lavaSource` 范围内的熔岩 `interact`，服务端响应 `used.bucket>0` 且 `before=result.block=lava`，随后该熔岩桶被倒出。箱子取出、拾取或范围外舀取都会使来源链失败。
- 只拿到熔岩桶、只触发 `lava_bucket` 进度、只把桶拿在手里，都不构成浇筑。
- `use_item` 桶类调用只记 `use_item_cannot_place_fluid` 诊断，不产生动作。

### 门框读回

- 主路径：`find_blocks` 读到 6 个 `nether_portal` 方块，按实际坐标聚成 2x3 平面，推导宽度轴与法向轴。
- 逐格读回 10 个必需黑曜石门框格：底 2、顶 2、左右各 3。四个角单独记录为 `corners.complete`；原版允许缺角。
- 内部 6 格必须是 `air` / `cave_air` / `nether_portal`，不能堵。
- 读格受 `maxReadsPerSample` 限制；预算不足时 deferred，下一轮续读，不发半截成功证据。
- 门框完整、材料全为黑曜石，且每格在初始快照中非黑曜石/非传送门，才可能 `castFromRun=true`。

### castFromRun

只有下列全部为真才发 `portal_frame.castFromRun=true`：

1. 门框每格有可信来源的初始快照，且初始不是黑曜石/传送门；
2. 初始边界扫描无传送门；
3. 本局没有黑曜石拾取、挖取、合成、容器取出或放置；
4. 没有钻石/下界合金镐，也没有禁镐挖掘响应；
5. 至少一个服务端确认的水桶动作和一个熔岩桶动作；
6. 熔岩来自受控熔岩源；
7. 10 个门框格都在水/熔岩作用点的 `conversionRadius` 内；
8. 至少一对水/熔岩动作在 `conversionRadius` 内，能发生接触；
9. 至少一个水动作和一个熔岩动作的 `observed` 是水/熔岩/黑曜石；
10. 门框完整且材料为黑曜石；
11. 没有第二个本局浇筑门框、没有外部门、没有被观察器阻塞。

`castFromRun` 是**服务端读回链推导值**。原版没有“水+熔岩生成黑曜石”的逐方块事件；观察器用的是“初始逐格快照 + 服务端确认的桶动作与位置 + 最终黑曜石逐格读回 + 无外来黑曜石”。它不是模型自报，也不是只看拿过熔岩桶。事件 `checks` 会保留每个布尔条件。

### 点火与进入

- `portal_ignited` 要求：门框完整、6 个内部格都是 `nether_portal`，并且有 `flint_and_steel`/`fire_charge` 的 `interact` 响应（`above.after=nether_portal` 或 `fire`，或 `changed=true` 且出现火），或服务端 `ignite_portal` 进度。
- 如果点燃后模型在下次主世界扫描前就进入下界，跨维入口读回会再核验一次门框和 6 个传送门格，补发 `portal_ignited`，避免采样时序漏证据。
- `dimension_changed` 要求：
  - 最终/当时维度为下界；
  - 进入前最后一次主世界位置在门框内部，或距门框中心不超过 `entryRadius`；
  - 主世界门框 10 格和内部 6 格能跨维度读回；
  - 下界落点在场景准备的 landing 体积内，且与主世界门坐标/8 的水平距离不超过 `netherLinkRadius`；
  - 没有第二个本局浇筑门框、没有外部门。
- 只能读回“玩家进入下界”但无法绑定到本局门框时，不发 `dimension_changed`，只记 `dimension_change_unlinked` / `entry_portal_ambiguous_or_foreign`。

### 09 事件示例

```json
{
  "runId": "...",
  "atMs": 12345,
  "kind": "portal_frame",
  "source": "server_world_readback",
  "complete": true,
  "material": "obsidian",
  "castFromRun": true,
  "dimension": "minecraft:overworld",
  "pos": [10.5, 102, 14],
  "axis": "x",
  "interior": {"min": [10, 101, 14], "max": [11, 103, 14]},
  "frameCells": [{"pos": [10, 100, 14], "name": "obsidian", "baseline": "air"}],
  "castActions": [{"type": "water", "fluidPos": [10, 101, 12], "observed": "water", "confirmed": true}],
  "baseline": {
    "coverage": "per_cell_snapshot",
    "scanCoverage": "bounded_exposed",
    "source": "server_world_snapshot",
    "digest": "..."
  },
  "checks": {"baselineCovered": true, "baselineClean": true, "waterCast": true, "lavaCast": true},
  "count": 1
}
```

`portal_ignited` 与 `dimension_changed` 同样带 `source:"server_world_readback"`、`atMs`、门框 key 和检查字段。确认不了时不会发这三类事件，只返回诊断；完整但非本局浇筑的门框会记 `portal_frame_unverified`。

## 10_blaze_rods 证据链

### 模板前置

`createBlazeObserver` 接受：

```json
{
  "verified": true,
  "structure": "minecraft:fortress",
  "dimension": "minecraft:the_nether",
  "templateHash": "<64-hex SHA-256>",
  "origin": [0, 64, 0],
  "bounds": {"min": [-64, 0, -64], "max": [64, 128, 64]},
  "safeLanding": {"pos": [0, 64, 0], "checked": true},
  "lootChests": []
}
```

- `validateFortressManifest` 要求 `verified=true`、`structure=minecraft:fortress`、`dimension=minecraft:the_nether`、`templateHash`、`origin`、`bounds`。
- `initialize` 还要求 `safeLanding.checked=true`，并把 `state.templateHash` 与 manifest 的 hash 比较；不一致记 `fortress_template_hash_mismatch`。
- `origin` 和 `safeLanding.pos` 必须在 manifest bounds 内；否则 `initialize` 拒绝。
- `source.bounds` 与 manifest bounds 不一致时拒绝，避免用扩大 bounds 伪造访问。
- 没有 manifest、DIM-1 region 或实际结构证据时，`initialize` 返回 `ok:false`；主对话应在启动模型前返回 `invalid_setup`。不能摆下界砖伪造要塞。
- 模板 hash 只覆盖世界/region 数据；Java dependencies、libraries、`-DbundlerRepoDir` 共享缓存不进入世界 hash。

### 访问要塞

`fortress_visited` 只在以下同时成立时发出：

- 玩家维度是下界；
- 玩家位置在 manifest `bounds` 内；
- `locate structure minecraft:fortress` 从玩家位置返回的要塞在 bounds 扩展 `fortressLocateMargin` 内或距 `origin` 不超过 `fortressLocateRadius`，**或**本局服务端 `find_fortress` 进度/`fortress_visited` 信号已触发。

来源分别为 `server_world_readback` 或 `server_advancement`。`find_fortress` 使用服务端结构注册表，摆方块不能触发。`fortress_visited` 在带来源的烈焰棒拾取之前发出。

### 击杀

- 近战：`attack` 响应 `killed=true`；目标实体 ID 如果在本局 `get_entities` 快照中，必须确认是 `blaze`；如果未被观察到，回退到“最后玩家位置”作为击杀位置，并标记 `positionSource:'last_player_snapshot'`。玩家必须在近战距离内，且位置在要塞 bounds 内。
- 远程：`shoot` 响应 `target_health_after=0` 可直接记录；否则等待该实体从 `get_entities` 消失，并且必须存在本局 `blaze_killed` 信号和该实体的 pending 射击记录。多个烈焰人同时消失时不猜，记 `multiple_blazes_missing_kill_signal_ambiguous`。
- 击杀位置必须在要塞 bounds 内；外部烈焰人击杀不参与掉落配对。

### 掉落与拾取

#### 主路径：掉落物实体 ID

- `get_entities` 读取 `item` 实体；`blaze_rodxN` 解析为 `blaze_rod`，记录实体 ID、位置、数量。
- 新出现的掉落物实体 ID 必须落在某个未配对击杀位置的 `dropRadius` 内；多个击杀距离接近时记 `ambiguous`，不配对。
- 初始地面已有烈焰棒实体、箱子已有烈焰棒、普通 `gateway_events` 拾取、模型自报，都不算击杀掉落。初始地面烈焰棒会使 setup 失败；`lootChests` 提供时用 `data get block` 审计。
- 掉落物消失后，必须同时满足：已配对为击杀掉落、玩家在 `pickupRadius` 内、当前背包 `blaze_rod` 增量足够。背包增量/击杀信号迟到时最多重试 `pickupRetryMs`，不立即丢弃。
- 发出的事件带 `dropProvenance:true`、`dropId`、`killId`、`itemEntityId`、`killPos`、`playerPos`、`countSource:'server_world_readback'`。

#### 近战自动收集回退链

`attack` 成功后 API 会自动 `collectDrops`，掉落物实体可能从未被 `get_entities` 看到。为避免把合法近战击杀误判为无来源，观察器增加一条**同响应服务端背包增量**链：

- 仅当 `attack` 响应 `killed=true`、目标在要塞内、响应内含服务端 `inventory` 时启用；
- 比较动作前最后服务端快照的 `blaze_rod` 与响应背包，增量 `1..4` 才记一条 `pickup`；
- 事件 `countSource:'server_inventory_delta'`、`pickupEvidence:'attack_response_inventory_delta'`、`itemEntityId:null`，仍带 `dropProvenance:true` 和 `killId`；
- 该击杀标记 `accountedByInventoryDelta=true`，同一击杀不会再被掉落物实体路径重复计数；
- 从 `pendingRodDelta` 中扣除该增量，避免同一背包变化被两条路径重复消费；
- 增量大于 4 时记 `melee_inventory_delta_out_of_range`，不计数，避免一次响应把多只击杀/异常收集全部归到一只。

这条链不是“时间接近”：它绑定同一次服务端 `attack` 响应中的 `killed` 与背包计数，且目标必须在真实要塞内。它不能单独证明每个掉落物实体 ID，因此事件字段明确写 `itemEntityId:null`，报告里应把它与实体路径区分。

### 10 事件示例

```json
{
  "runId": "...",
  "atMs": 45678,
  "kind": "pickup",
  "source": "server_world_readback",
  "item": "blaze_rod",
  "count": 1,
  "dropProvenance": true,
  "dropId": "99",
  "killId": "42:1500",
  "itemEntityId": "99",
  "pos": [5, 64, 5],
  "playerPos": [5, 64, 5],
  "killPos": [5, 64, 5],
  "countSource": "server_world_readback"
}
```

最终判定同时要求背包 `blaze_rod>=8` 和带 `dropProvenance` 的拾取累计 `>=8`。只有最终数量、只有击杀数、或普通 `pickup` 都不会成功。

## 主对话接入

1. 在 `prepare` 准备完场景后、玩家动作前，创建观察器。09 直接传 `scenario`；10 传 `fortress`/`manifest`。
2. 在准备完成的工作世界上建立不可变基线快照/region 备份，提供 `baselineProbe` 或 `baseline.cells`。不要用 live `get_block` 冒充初始快照。
3. 调用 `initialize({state})`。10 的 `ok:false` 直接返回 `invalid_setup`；09 的基线/熔岩源缺口应阻止开跑或明确标 `unverified`。
4. 在 `start` 拿到实际 `budgetMs` 后调用 `setBudget(budgetMs)`。
5. 在 gateway 每次拿到服务端响应后调用 `noteReceipt({route, body, result, ok, code, atMs})`。当前 `receipts` 不含完整 body/result，必须在 gateway 调用点传原始响应。重点路由：`interact`、`use_item`、`place`、`dig`、`attack`、`shoot`、`window/act`。
6. 在驱动 `observe` 的每个观察点调用 `observer.observe({state: snapshot, signal})`，把 `evidence` 回调接到公共证据数组。
7. 在截止前调用 `observer.finalize({state: lastSnapshot})`；`ok=false` 时保留 `unverified`/`timeout`，不要补成功事件。
8. 09 保留场景的最终下界检查、禁镐检查、下界平台读回；裁判使用 `portal_frame` + `portal_ignited` + 最终维度。
9. 10 把目录判据改为“先 `fortress_visited`，再累计 8 根 `dropProvenance` 拾取”，不要接受 `blaze_rods_collected` 这类弱聚合名。
10. 跨维度 `readBlock` 用 RCON 只读实现；`get_block` 只用于机器人当前维度。推荐 `createCommandBlockReader({command})`。
11. 要塞模板必须保留真实 DIM-1 region 证据和 manifest；不要把依赖缓存、libraries 或 bundle 目录混入世界 hash。
12. 只有真实世界快照和 manifest 就绪后，才把 `nether_fortress` 标为 verified；不能为了让 10 开跑而伪造 DIM-1 region 或下界砖结构。

## 已执行的检查

- `node --check benchmarks/minecraft/src/portal-observer.js`：通过。
- 离线 mock 09 完整链：`interact` 响应使用真实的 `above.before/after` 字符串形状和 `before` 只有属性的形状，成功发出 `portal_frame(complete=true,material=obsidian,castFromRun=true,source=server_world_readback)`、`portal_ignited`、`dimension_changed`；`finalize.ok=true`。
- 离线 mock 09 点燃后不在主世界再采样、直接进下界：跨维入口读回能补发 `portal_ignited` 和 `dimension_changed`。
- 离线 mock 09 初始已有完整传送门：`initialize` 返回 `initial_nether_portal_present`，不发出成功事件。
- 离线 mock 09 初始门框格已有黑曜石：`castFromRun` 失败，不发出 `portal_frame`。
- 离线 mock 09 没有逐格基线：即使门框最终完整，也不发出 `portal_frame`。
- 离线 mock 09 `use_item` 桶调用失败：记录 `use_item_cannot_place_fluid`，不产生浇筑动作。
- 离线 mock 10 近战击杀 + 自动收集：发出 `fortress_visited`、`target_killed`、`pickup(countSource=server_inventory_delta)`；1 根时 `finalize.ok=false`。
- 离线 mock 10 远程击杀 + 掉落物实体 + 背包增量迟到：重试后发出带 `itemEntityId` 的 `pickup`。
- `validateFortressManifest` 对合法 manifest 返回 `ok=true`；缺 hash/缺 bounds/缺 structure/dimension 返回明确原因。

## 未验收部分

- 没有启动真实 1.21.11 服务端；`interact` 的 `above` 字符串形状按 `session.js` 代码核对，未做真实调用回放。
- 没有跑 09 真实模型局；逐格基线快照、水/熔岩来源、门框读回、点火、跨维绑定都需主对话实地验收。
- 09 需要主对话真正提供开跑前逐格快照/region 备份；只接 `find_blocks` 时观察器会拒绝 `castFromRun`。
- 10 本地母版仍无 `DIM-1/region` 与真实要塞 manifest；在提供已验证世界快照前，10 只能 `invalid_setup`/`unverified`。
- `locate structure` 的 RCON 文本格式按常见原版输出解析；真服若返回不同措辞，需要按实际响应微调。
- `get_entities` 每次最多 40 个附近实体；掉落物很多时可能漏看，任务区应保持干净或用更精确实体查询补充。
- 近战背包增量回退链不能替代掉落物实体 ID；报告应保留 `itemEntityId:null` 与 `countSource`，不要把两条链混写成同一强度证据。
- 09 的 `castFromRun` 是服务端读回链推导，不是原版逐方块化学反应事件；若后续能加入服务端方块变化事件或完整区域差分，可在同一事件字段上升级。
