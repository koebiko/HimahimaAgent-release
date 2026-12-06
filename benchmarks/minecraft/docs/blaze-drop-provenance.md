# 烈焰棒掉落来源与本局归属（10_blaze_rods）

日期：2026-11-14。范围：`src/blaze-observer.js`、`src/assets/blaze/`、本文。
本轮不启动服务器、不调用模型、不修改公共 `live.js` / `gateway.js` / `evaluator.js` /
`catalog.json` / README / `src/scenarios/nether.js` / `world.js` / `processes.js` /
`worker.js` / `cli.js`，也不修改 `cairn-fork` 或 `mc-agent-api`。

主对话正在并行改造运行与存储层：世界模板只复制世界，`libraries` 和 `versions`
通过共享依赖缓存复用；本模块的 datapack 只写入每局世界副本，不把依赖缓存计入
世界模板 hash。10 的真实要塞模板与 manifest 继续保留 DIM-1 region 证据。

## 结论

| 项目 | 状态 | 说明 |
|---|---|---|
| 10_blaze_rods 场景声明 | 已存在 | 起点、装备、初始禁用物、真实要塞模板前置由 `src/scenarios/nether.js` 声明 |
| 10_blaze_rods 来源观察器 | 本轮实现 | `src/blaze-observer.js` 可注入 `command` / `readBlock` / `call` / `evidence` |
| 10 的 datapack 模板 | 本轮实现 | `src/assets/blaze/`，可合并进每局 `benchmark` datapack |
| 10 真实要塞模板 | 已存在 | `templates/nether-fortress-1.21.11-20261114h`，manifest `verified:true`、`templateHashScope:"world-directory-v1"`，含 5 个 DIM-1 region 文件（842 chunks）、真实 fortress pieces、nether_bricks 读回和 blaze spawner；`libraries`/`versions` 走共享 `.bundler-cache`，不计入世界 hash |
| 10 真服验收 | 未完成 | 本轮未启动服务器，未在真实对局中验证 datapack tick/load 和 8 根拾取；不能标记 `model_verified` |
| 09_cast_portal 完整来源链 | 并行模块已实现 | `src/portal-observer.js` 的 `createPortalObserver` / `createNetherObserver`；第 7 节给出主对话接入和验收边界 |

本模块只在证据足够时返回：

- `fortress_visited`：来自服务端真实结构进度、模板 bounds 和 sentinel 方块读回；
- `pickup {item:'blaze_rod', count, dropProvenance:true, source:'server_world_readback'}`：
  每根棒带本局 run 标记、唯一掉落实体 UUID、唯一 drop id、掉落位置和本局击杀计数。

来源不足时保持 `unverified`，不会把普通 gateway `pickup` 或模型自报冒充 `dropProvenance`。

## 1. 为什么现有 pickup 不够

当前服务端事件只提供：

```json
{"type":"pickup","item":"minecraft:blaze_rod","count":1,"seq":42,"t":1760000000000}
```

gateway 归一化后是 `{kind:'pickup', item, count, source:'gateway_events'}`。
它没有掉落实体 UUID、没有击杀关联、没有物品 custom_data，也没有容器/玩家丢弃标记。
因此以下推断都不能作为真值：

- “拾取事件发生在击杀后几秒内”；
- “玩家当时在要塞附近”；
- “模型说他打了烈焰人”；
- “最终背包有 8 根，所以 8 根都来自本局击杀”。

同理，原版进度也不够：

- `minecraft:nether/obtain_blaze_rod` 是 `inventory_changed`，没有 count 条件；
- `minecraft:adventure/kill_a_mob` 的 blaze 分支只证明“杀过至少一只”，没有数量；
- `minecraft:player_killed_entity` 是玩家一次性进度，不能自然地为每次击杀重复触发；
- `minecraft:inventory_changed` 无法区分箱子、玩家丢弃后重捡、跨 run 物品。

所以 10 的 8 根必须由“本局真实击杀产生的掉落实体”与“最终持有的同一批物品”关联，
不能由时间邻近或最终数量单独推出。

## 2. 1.21.11 接口核查

以下结论来自本地原版 `server-1.21.11.jar` 的静态检查，不是真服运行结论。

| 接口 | 核查结果 | 本轮用途 |
|---|---|---|
| `data/minecraft/loot_table/entities/blaze.json` | 玩家击杀条件 `minecraft:killed_by_player`，`set_count` 0..1，`enchanted_count_increase` 受 looting 影响 | 覆盖该表并追加 custom_data 标记 |
| `minecraft:set_custom_data` | 存在于 loot function 注册表；schema 字段为 `tag` | 给新掉落实体写入本局 run 标记和 `benchmark_registered:"no"` |
| `minecraft:copy_custom_data` | 存在；有 `source` 和 `ops` 字段 | 本轮不需要，未使用 |
| `minecraft:thrown_item_picked_up_by_player` | 存在；原版用于 allay 交付等“被实体投掷/交付”的物品 | 不适用于击杀掉落的 item entity；掉落物没有 thrower，不能拿它证明拾取 |
| `minecraft:player_picked_up_item` | 1.21.11 中不存在该 trigger | 不能假设存在 |
| `minecraft:player_killed_entity` | 存在，但是一次性 advancement trigger | 不用它替代逐次击杀计数 |
| `minecraft:killed:minecraft.blaze` scoreboard 统计 | 原版玩家统计 criterion | 记录本局玩家击杀烈焰人的总增量 |
| `minecraft:picked_up:minecraft.blaze_rod` scoreboard 统计 | 原版玩家拾取统计 criterion，只在玩家拾取 item entity 时增加 | 要求 `pickupStat.delta >= credited`，拒绝只从容器取出、漏斗转移或复制得到的来源棒 |
| `data modify entity @s Item.components...` | 1.21.11 item stack NBT 使用 `components` | 给掉落实体写入唯一 id、UUID、位置 |
| `data get entity @s Item.count` | 读取 item entity 当前堆叠数量，`execute store result` 可存入 int | 在注册掉落时记录 `benchmark_drop_count`，防止拆分/复制后超额计数 |
| `function <namespace>:<path>` | 直接调用已加载函数；函数体无匹配实体也不会被当成“函数不存在” | 启动探测与每轮补扫，避免 `execute if function` 在空掉落时误报 |
| `data get entity <player> Inventory[{id:"minecraft:blaze_rod"}]` | 可按 item id 过滤读取背包物品栈 | 读回最终持有棒的 custom_data |
| `minecraft:location` + `structures=minecraft:fortress` | 原版 `nether/find_fortress` 使用真实结构判定 | 证明玩家位置匹配真实要塞结构，而不是摆砖 |

核查命令示例（只读 jar，不启动服务端）：

```powershell
# h 模板通过 -DbundlerRepoDir 复用共享依赖缓存，jar 不在世界目录内
$jar = 'benchmarks/minecraft/.bundler-cache/versions/1.21.11/server-1.21.11.jar'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $jar))
$e = $z.GetEntry('data/minecraft/loot_table/entities/blaze.json')
$r = New-Object System.IO.StreamReader($e.Open())
$r.ReadToEnd()
$r.Close()
$z.Dispose()
```

`set_custom_data` / `copy_custom_data` 的注册表名在混淆类 `fpt.class` 中可见；
`minecraft:thrown_item_picked_up_by_player` 在 `aj.class` 中可见；
`player_picked_up_item` 搜索为 0。

## 3. 10_blaze_rods 的实现

### 3.1 来源链

```text
玩家击杀烈焰人
  -> 原版 blaze loot table 的 killed_by_player 条件
  -> datapack 覆盖表追加 benchmark_blaze_drop + benchmark_run + benchmark_registered:"no"
  -> tick 函数只处理仍为 "no" 且未注册的新掉落实体
  -> 分配唯一 drop id，写入实体 UUID、掉落数量、掉落位置、当前击杀统计
  -> 每轮 observe 再直接调用一次 tick 函数，补扫未合并 tick tag 时的落地掉落
  -> 物品被拾取，custom_data 随物品栈进入背包
  -> observer 读回背包中的 blaze_rod custom_data
  -> 按 drop id / 实体 UUID 去重，排除无标记、跨 run、要塞外掉落
  -> 与本局击杀增量、要塞访问证据合并
  -> 只有满足条件才输出 pickup {dropProvenance:true}
```

关键点：

- 掉落表保留 `minecraft:killed_by_player`，所以带标记的棒只可能来自玩家击杀；
- `benchmark_run` 是本局 runId，跨 run 的棒不会匹配；
- `benchmark_drop_id` 只由服务端 tick 函数分配；
- `benchmark_drop_uuid` 是掉落实体 UUID 的副本，用来做唯一实体去重；
- `benchmark_drop_count` 是注册时 item entity 的实际堆叠数量；背包中同一 drop id
  的累计数量不能超过它，拆分物品或复制物品不会放大来源计数；
- `benchmark_drop_pos` 是掉落实体首次被 tick 函数看到时的位置，用来拒绝要塞外击杀；
- 三个计分板 objective 固定为 `blaze_seq`（dummy，drop 序号）、`blaze_kills`
  （`minecraft.killed:minecraft.blaze`）和 `blaze_picked`
  （`minecraft.picked_up:minecraft.blaze_rod`），名字都保持在 16 字符限制内；
- `blaze_picked` 的增量是本局玩家实际从地上拾取烈焰棒的计数；它包含无标记棒，
  所以只要求 `delta >= credited`，不要求相等；容器取出、漏斗转移、命令复制不会
  增加该统计，因此这些路径不能凑够 credited；
- 玩家丢弃再捡起时 `benchmark_registered` 已为 "yes"，tick 函数不会重新分配，所以同一
  掉落不会被重复计数；
- 箱子/开跑前已有的棒没有本局标记，不会被计入。

### 3.2 掉落数量

不把“8 根”写成“8 次击杀”：

- 原版每次玩家击杀掉落 0..1 根；
- looting 可能增加数量；
- 8 根可能来自少于或多于 8 次击杀；
- 判定只累计“带唯一来源标记的当前持有棒”，并要求最终持有至少 8 根。

### 3.3 要塞访问

`fortress_visited` 只有同时满足以下条件才产生：

1. 模板 manifest 通过 `verified:true` 和 `templateHash`；
2. 模板有真实 `minecraft:the_nether` bounds；优先使用 `manifest.fortress.bounds`
   （真实要塞 piece 范围），缺失时才退回顶层 `manifest.bounds`；
3. 服务端 `benchmark:10_blaze_rods/find_fortress` 或原版
   `minecraft:nether/find_fortress` 完成为 true；
4. 玩家在真实要塞 bounds 内；
5. 模板 sentinel 读回匹配。观察器从 `manifest.fortress.blockSample` 取真实
   `minecraft:nether_bricks` 样本，从 `manifest.blazeArea` 取 `minecraft:spawner`
   样本；也可显式传 `sentinelBlocks`；
6. 默认 `requireTravel:false`。当前真实模板的 `origin` 位于要塞 bounds 内（安全落点），
   这是合法 manifest；若比赛规则要求必须从要塞外步行进入，显式设置
   `requireTravel:true`，此时 origin 在 bounds 内会以 `fortress_origin_inside_bounds`
   拒绝初始化。默认模式会在 `prepare()` 记同名 warning，但仍用 advancement +
   bounds + sentinel 证明玩家确实在真实要塞内。

不满足时 `fortress_visited` 不产生，结果保持 `unverified` 或初始化
`fortress_template_unverified`。`originInsideBounds` 会写入事件，供审计区分
“模板安全落点在要塞内”和“玩家后来走入要塞”。

## 4. 观察器接口

```js
import {
  createBlazeObserver,
  blazeDatapackFiles,
  parseSnbt,
} from './blaze-observer.js';

const observer = createBlazeObserver({
  runId,
  player: 'Skill_Agent',
  command: text => command(text, signal), // 必填，服务端命令回执字符串
  readBlock: async (pos, dimensionOrOptions) => ({ name: 'minecraft:nether_bricks' }), // 可选
  call: async (route, body) => client.call(route, body), // 可选，gateway/API 回退
  evidence: async () => currentEvidence, // 可选 pull 源；也可传 event => collector.push(event) 作为 push sink
  now: () => elapsed(), // 返回本局 atMs
  fortress: config.templateManifest.nether_fortress,
  requireTravel: false, // 当前真实模板的安全落点在要塞 bounds 内
  rejectReissuedDrops: true, // 观察到同一 drop 被玩家重新丢出时污染该 drop id
  requireEntityLifecycle: false, // 严格局可要求先见掉落实体、再见背包
  requirePickupStat: true, // 要求 blaze_picked 增量覆盖 credited
  installDatapack: async (files, meta) => { /* 写入每局世界副本 datapack */ },
});
```

`readBlock` 会先尝试 `(pos, {dimension, probe, role})`，再回退到 `(pos, dimension)`，
以兼容共享层的两种只读读块接口。`evidence` 若声明了一个参数，会被当作 push sink；
push 事件带 `replace:true` 和稳定 `evidenceId`，消费方应按 id 替换而不是无限追加。
主路径仍应使用 `collect().events` / `takeEvidence()` 的当前集。

`now` 应传本局 elapsed 时钟。若既不传 `now` 也不传 `startedAtMs`，观察器会使用
wall clock 并记 `wall_clock_atMs` 警告；这样的 `atMs` 会超出 runner 的任务预算，
评估器会过滤掉这些事件，因此不会造成假通过，但本局也不可能成功。

返回对象：

| 成员 | 用途 |
|---|---|
| `prepare()` | 安装/探测 datapack、建立击杀基线、校验要塞模板与 sentinel |
| `collect({counts, dimension, atMs})` | 读击杀统计、背包棒、活着的掉落实体、要塞状态；返回当前证据集 |
| `takeEvidence()` | 返回当前规范事件集：`fortress_visited` 在前，当前持有的 pickup 在后 |
| `snapshot()` | 返回审计快照：drop ledger、背包栈、拒绝原因、警告 |
| `verdict({counts, dimension})` | 返回 `success` / `unverified` / `pending` 及理由 |

`scanDropEntities` 默认 true，会每轮读一次要塞范围内仍在地上的 blaze_rod item
entity，用来把 `pickupProof` 提升到 `entity_lifecycle`。如果命令开销需要控制，
可以设为 false；此时仍可用背包 custom_data 的唯一 drop id 判定，但 `pickupProof`
会保持 `inventory_identity`。

`rejectReissuedDrops` 默认 true：如果 observer 在世界中看到同一 `benchmark_drop_uuid`
对应的当前 item entity UUID 已经变化，说明物品被玩家重新丢出、拆分后丢出或被命令
复制，该 drop id 记 `reissued` 并拒绝计入。`requireEntityLifecycle` 默认 false；
设为 true 时只接受“先看到 drop 实体、随后实体消失、同一 drop id 出现在背包”的
`entity_lifecycle` 路径，会拒绝快速拾取产生的 `inventory_identity`。

`requirePickupStat` 默认 true：`prepare()` 建立 `blaze_picked` 基线，`collect()`
要求 `blaze_picked` 增量不小于 credited。容器取出、漏斗转移、命令复制不会增加该
统计，所以即使背包里有带 marker 的棒，也不会被计入。若真服上该 criterion 不可用，
`prepare()` 抛 `pickup_objective_unavailable`，主对话应按 `invalid_setup` 处理。

`collect()` 每轮先直接调用 `benchmark:blaze/tick` 一次，再读背包。这样即使主对话
只安装了函数而漏合并 tick tag，仍能补注册还在世界里的掉落；持续掉落注册仍要求
tick tag 正确合并，否则极快拾取可能落在两次 observe 之间。

### 4.1 关键集成要求

`takeEvidence()` 返回的是**当前观察集**，不是历史累计集。主对话每轮 observe 必须用
它替换该观察器上一轮的事件，不能把历史 pickup 事件一直 append：

```js
const blazeState = await observer.collect({
  counts: state.counts,
  dimension: state.dimension,
  atMs: elapsed(),
});
blazeEvidence.splice(0, blazeEvidence.length, ...blazeState.events);
return {
  ...state,
  evidence: [...baseEvidence, ...blazeEvidence],
};
```

原因：如果玩家先捡到 8 根带来源的棒，随后丢掉 4 根并换成 4 根箱子棒，最终背包仍是
8 根，但只有 4 根有本局来源。历史累计会把之前的 8 次 pickup 留着，可能造成假通过；
当前集只会累计当前持有的 4 根带来源棒，评估器仍要求 8 根，因此不会通过。

评估器的 `evaluateSteps` 按数组顺序查找事件，所以 `takeEvidence()` 把
`fortress_visited` 放在 pickup 前面。每个事件仍带真实的 `atMs` / `observedAtMs`；
不再把 fortress 时间改写成 0。fortress 在同一个 observe pass 中先于 pickup 检测，
因此正常时间顺序也满足评估器的阶段顺序。

### 4.2 事件示例

```json
{
  "runId": "9d9ad77c-be2f-43c1-a0cd-fd841298f38a",
  "atMs": 123456,
  "detectedAtMs": 123456,
  "observedAtMs": 123456,
  "kind": "fortress_visited",
  "count": 1,
  "source": "server_advancement",
  "advancement": "benchmark:10_blaze_rods/find_fortress",
  "dimension": "minecraft:the_nether",
  "structure": "minecraft:fortress",
  "templateHash": "sha256:...",
  "bounds": {"min": [-257, 48, -457], "max": [-33, 77, -321]},
  "templateBounds": {"min": [-273, 32, -473], "max": [-17, 93, -305]},
  "originInsideBounds": true,
  "boundsCheck": "passed",
  "sentinelCheck": "passed"
}
```

```json
{
  "runId": "9d9ad77c-be2f-43c1-a0cd-fd841298f38a",
  "atMs": 130000,
  "kind": "pickup",
  "item": "blaze_rod",
  "count": 2,
  "source": "server_world_readback",
  "dropProvenance": true,
  "dropId": 17,
  "dropUuid": "1,2,3,4",
  "dropEntityUuid": "1,2,3,4",
  "runMarker": "9d9ad77c-be2f-43c1-a0cd-fd841298f38a",
  "dropPos": [12.5, 64.0, -3.5],
  "playerPos": [13.0, 64.0, -2.0],
  "killCountAtDrop": 6,
  "killCountAtRead": 7,
  "killDelta": 7,
  "dropCount": 2,
  "pickupProof": "entity_lifecycle",
  "inventory": {"path": "Inventory", "component": "minecraft:custom_data", "stackIndexes": [9], "slots": [9]}
}
```

`fortress_visited.atMs` 是首次观察到 advancement + bounds + sentinel 同时成立的
本局时间；pickup 的 `atMs` 是读回背包的时间，不是掉落生成时间。真实的生成时间由
tick 函数在该 tick 内分配 drop id 来界定；`dropEntity.firstSeenAtMs` 记录 observer
第一次看到实体或背包物品的时间。

`pickupProof` 有三种：

- `entity_lifecycle`：observer 曾在世界读回中看到同一 UUID 的掉落实体，后来该实体
  不在世界、同一 drop id 出现在背包；这是最强路径；
- `entity_still_present`：observer 读到背包中的 drop id 时，同 UUID 的实体仍在世界；
  这可能是玩家拆分后把一部分丢回地面，也可能是复制/异常。observer 用
  `benchmark_drop_count` 截断总量，并在快照中保留实体状态供审计；
- `inventory_identity`：observer 没在两轮轮询之间抓到实体（例如拾取很快），但背包
  物品带有服务端 tick 函数分配的唯一 drop id 和实体 UUID，且 run 标记、击杀增量和
  要塞范围都匹配。拾取由“该服务端分配的物品现在在玩家背包里”推出。严格局可设
  `requireEntityLifecycle:true` 拒绝这一路径。

本模块不把每根棒绑定到某一次具体击杀。绑定的是“本局玩家击杀来源 + 唯一掉落实体 +
当前持有”。如果比赛要求逐次击杀 id，需要在 datapack 中再加 kill ledger，本轮没有
声称已经做到逐杀 1:1。

## 5. 去重与拒绝路径

| 路径 | 处理 |
|---|---|
| 箱子/开跑前已有的棒 | 没有 `benchmark_blaze_drop` / 本局 `benchmark_run`，不计入 |
| 跨 run 的带标记棒 | `benchmark_run` 不匹配，不计入 |
| 玩家丢弃后重捡 | 同一 drop id 只计一次；若 observer 看到重新丢出的新 item entity，`rejectReissuedDrops` 会污染该 id 并拒绝 |
| 玩家拆分后丢出/命令复制 | 当前 item entity UUID 与 `benchmark_drop_uuid` 不同，记 `reissued`，不计入 |
| 容器中转 | 箱子原生棒无标记，拒绝；合法掉落经容器中转后仍带原 drop id，当前实现不额外做容器交互账本 |
| 只从容器取出/漏斗转移/命令复制 | `blaze_picked` 增量不足，`pickupStatMismatch` 记数并清空本轮 pickup 事件 |
| 同一 drop id 出现在多个背包栈 | 合并计数；若 UUID 不一致，标记 invalid 并拒绝 |
| 同一 UUID 多个 drop id | 由 tick 函数 guard 阻止；observer 发现后标记警告/拒绝 |
| 同一 drop id 的背包数量超过 `benchmark_drop_count` | `inventory_count_exceeds_drop_count`，截断到注册数量，防止拆分/复制放大 |
| 要塞外击杀掉落 | `benchmark_drop_pos` 超出模板 bounds + margin，不计入 |
| 玩家在要塞外、掉落被击退进 bounds | `benchmark_player_pos` 也必须在 bounds + margin 内 |
| 本局没有玩家击杀增量 | `killDelta<=0`，不计入 |
| drop 注册时的击杀计数不在本局 `(baseline, current]` | `benchmark_kill_count` 不属于本局击杀，不计入 |
| 击杀统计读回失败 | 本轮所有 pickup 暂不计入，verdict 记 `kill_score_unverified` |
| 最终背包少于 8 根带来源棒 | `credited_below_eight`，不成功 |
| 最终背包有 8 根但部分是箱子棒 | 箱子棒无来源，credited 仍不足 8，不成功 |
| 摆放下界砖伪造要塞 | 原版 `find_fortress` 结构判定不通过；模板 sentinel 也要求真实方块 |
| 开局就在要塞 bounds 内 | 当前真实 manifest 的安全落点如此；默认允许并记 warning。若显式 `requireTravel:true`，初始化以 `fortress_origin_inside_bounds` 拒绝 |

关于容器：如果一根**本来由本局击杀掉落**的棒被玩家放进箱子再取出，它仍带本局标记和
唯一 drop id，来源仍然是本局击杀。本模块拒绝的是“箱子原生棒/开跑前棒”，不是拒绝玩家
对合法掉落物的中转。若比赛规则要求“必须从地面直接拾取”，需要额外的容器交互账本，
本轮没有实现。

## 6. 公共层集成

### 6.1 安装 datapack

优先在每局服务端启动前，把 `blazeDatapackFiles({runId, player})` 写入**每局世界副本**
的 `<level>/datapacks/benchmark/`。`blazeDatapackFiles` 是权威生成器；
`src/assets/blaze/` 是带 `__RUN_ID__` / `__PLAYER__` 占位符的人工审阅模板。
模板世界目录本身不应被写入；依赖缓存（`libraries`、`versions`、bundle repo）由
共享层复用，不进入世界模板 hash，也不应因为本 datapack 而被复制进每个模板。

```js
import { blazeDatapackFiles } from './blaze-observer.js';

const files = blazeDatapackFiles({ runId, player: PLAYER });
for (const [relative, content] of Object.entries(files)) {
  if (relative === 'pack.mcmeta') continue; // 复用 live.js 已写的 pack.mcmeta
  const target = path.join(pack, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}
```

如果目标 datapack 已有 `data/minecraft/tags/function/tick.json` 或 `load.json`，
必须合并 `values`，不要覆盖其他题的 tick/load 函数。

如果只能在服务端启动后安装，`prepare()` 的 `installDatapack(files, meta)` 会随后执行
`reload`；但首选仍是启动前写入，避免 `reload` 与开跑竞争。`prepare()` 会直接调用
`benchmark:blaze/load` 和 `benchmark:blaze/tick` 探测；`datapackProbe` 若为 `failed`，
说明函数没有加载成功，主对话应在启动模型前按 `invalid_setup` 处理。探测不再使用
`execute if function`，因为空掉落时该形式会返回 `Test failed`，不能区分“函数不存在”
和“函数存在但没有匹配实体”。

### 6.2 准备与观察

```js
const blaze = createBlazeObserver({
  runId,
  player: PLAYER,
  command: text => command(text, signal),
  now: elapsed,
  fortress: config.templateManifest.nether_fortress,
  requireTravel: false,
  installDatapack: async files => { /* 或在这里写入 */ },
});

await blaze.prepare();

// 每轮 observe
const state = await blaze.collect({
  counts: snapshot.counts,
  dimension: snapshot.dimension,
  atMs: elapsed(),
});
blazeEvidence.splice(0, blazeEvidence.length, ...state.events);

// 结束/超时前再读一次，确保最终背包被最新快照覆盖
const final = await blaze.collect({
  counts: finalCounts,
  dimension: finalDimension,
  atMs: elapsed(),
  final: true,
});
```

`prepare()` 会在以下情况抛错，主对话应映射为 `invalid_setup`，不要启动模型：

- `datapack_probe_failed`（默认 `requireDatapack:true`）；
- `pickup_objective_unavailable`（默认 `requirePickupStat:true`）；
- `fortress_template_missing` / `fortress_template_unverified`；
- `fortress_bounds_missing`；
- `fortress_origin_inside_bounds`（仅 `requireTravel:true` 时）；
- `fortress_sentinel_mismatch:<pos>`；
- `fortress_dimension_mismatch`。

当前真实 manifest 的 `origin` 在要塞 bounds 内；默认 `requireTravel:false` 会记
`fortress_origin_inside_bounds` warning 而不是拒绝。若赛事要求“必须从要塞外进入”，
才设 `requireTravel:true`。

`collect()` 不抛这些致命错误；它把读回失败记入 `warnings` / `errors` 并返回
`unverified`。

`observer.verdict()` 是诊断用，不是 runner 的提前停止条件。玩家刚进要塞时它通常还是
`unverified`（credited < 8）；主对话应继续按 evaluator 的 `success`、agent 退出或
任务超时来结束，不能因为 observer 暂时 `unverified` 就提前判失败。

### 6.3 与已有 `find_fortress` 信号去重

现有 `live.js` 已会把 `benchmark:10_blaze_rods/find_fortress` 归一化成
`fortress_visited`。主对话应二选一：

1. 由本观察器拥有 `fortress_visited`（推荐，事件带模板 hash、bounds、sentinel 证据）；
2. 或保留 live.js 事件，但让观察器只输出 pickup，并确保 `fortress_visited` 仍由
   服务端 advancement 来源产生。

不要同时把两份 `fortress_visited` 都 append；虽然评估器按 `count>=1` 不会因此失败，
但审计记录会重复。推荐在合并证据时按 `kind` 去重，保留观察器版本。

### 6.4 最终判定

只有同时满足以下条件才可把本局标为成功：

- `final.verdict.outcome === 'success'`；
- 评估器 `inventory.blaze_rod >= 8`；
- `final.events` 中 `fortress_visited` 至少 1 次；
- pickup 的 `count` 合计 >= 8，且每条都是 `dropProvenance:true` /
  `source:'server_world_readback'`；
- 没有把箱子棒、跨 run 棒、要塞外掉落、超过 `dropCount` 的复制数量计入；
- `kill.verified === true`，且 `kill.delta >= 1`；
- `pickupStat.verified === true`，且 `pickupStat.delta >= credited`。

真服跑通前，只能写 `implemented`，不能写 `model_verified`。

## 7. 09_cast_portal 的接入链

09 的独立观察器由并行子代理实现于 `src/portal-observer.js`
（`createPortalObserver` / `createNetherObserver`），本模块不重复实现，也不改
`src/scenarios/nether.js` 或 `docs/production-nether.md`。主对话接入时应把它和
10 的 `createBlazeObserver` 并列接线；两者都只读服务端响应，不根据请求体或模型
自报生成成功事件。

> 集成警告：`src/portal-observer.js` 目前也导出了一个同名但签名不同的
> `createBlazeObserver`，并且 `createNetherObserver({taskId:'10_blaze_rods'})`
> 会路由到它。10 必须显式从 `src/blaze-observer.js` 导入本模块的
> `createBlazeObserver`，不要经 `createNetherObserver` 间接取得 10 的观察器。
> 两者不要同时接线，否则会出现两套来源判定和两份 pickup 事件。09 只用
> `createPortalObserver` / `createNetherObserver({taskId:'09_cast_portal'})`。

### 7.1 观察器已覆盖的服务端观察

1. **起点快照**：在 prepare 阶段记录铸造区 bounds、初始方块表；要求铸造区没有
   `obsidian`、没有 `nether_portal`，初始背包没有黑曜石/钻石镐/下界合金镐。
2. **水/熔岩使用**：只接受 `interact` 路由的桶类服务端响应。`mc-agent-api` 的
   `use_item` 对桶返回 `need_block_target`，不能用它证明浇筑；观察器会记录该诊断。
   `interact` 的 `used`/`before`/`after`/`above` 必须来自服务端结果，请求体只用于
   坐标关联。仅 `lava_bucketed` 进度不足以证明熔岩被放进门框模具。
3. **门框差分**：在玩家可建模区域内轮询 `obsidian` 和 `nether_portal`。发现 portal
   方块后，由 2x3 内部门平面推导 14 个黑曜石门框位置，逐个读回。
4. **来源判定**：每个门框位置在起点快照中不是 obsidian，最终是 obsidian；本局有
   水/熔岩使用记录；初始背包无黑曜石；区域内没有开跑前门。四项同时成立才设置
   `castFromRun:true`。
5. **点火**：`item_used_on_block` + flint_and_steel 对 obsidian 的服务端进度，
   且门框内部出现 `nether_portal` 方块；只拿“用打火石点过黑曜石”不够。
6. **进入**：记录维度变化前的玩家位置，要求在该门框附近；维度变为下界；下界落点
   在预置平台范围内。只拿 `enter_nether` 不够，不能证明走的是本局门。

### 7.2 主对话调用方式

```js
import { createNetherObserver } from './portal-observer.js';

const portal = createNetherObserver({
  taskId: '09_cast_portal',
  runId,
  player: PLAYER,
  elapsed,                    // 本局 elapsed 时钟，返回毫秒
  budgetMs,
  scenario: spec,             // buildScenario 的结果，含铸造区 bounds/lavaSource
  command: text => command(text, signal),          // 只读 RCON
  readBlock: (pos, options) => readBlock(pos, options), // 跨维度只读
  call: (...args) => client.call(...args),
  evidence: event => evidence.push(event),
});

await portal.initialize({ state: preparedSnapshot, signal });
portal.setBudget(budgetMs);

// gateway 每次拿到服务端响应后：
portal.noteReceipt({ route, body, result, ok, code, atMs: elapsed() });

// 每个 observe 点：
await portal.observe({ state: snapshot, signal });

// 截止前：
const portalVerdict = await portal.finalize({ state: lastSnapshot, signal });
```

`noteReceipt` 的 `body` 只用于坐标/物品关联，`result` 必须是服务端响应；失败响应
传 `ok:false`，观察器不会从失败请求生成浇筑、点火或进入事件。

门框推导可以直接按 portal 方块的包围盒做。若允许更大的门，按实际 interior 包围盒
取 perimeter。标准 2x3 门、门平面沿 x 轴（z 固定）、内部 `x0..x0+1`、`y0..y0+2`
时，14 个门框位置是：

```text
(x0-1..x0+2, y0-1, z)        4 个底部
(x0-1..x0+2, y0+3, z)        4 个顶部
(x0-1, y0..y0+2, z)          3 个左侧
(x0+2, y0..y0+2, z)          3 个右侧
```

门平面沿 z 轴时交换 x/z。对每个位置做 `execute if block <pos> minecraft:obsidian`
或注入的 `readBlock`，并把起点快照的同一位置一起记录。这样 `frameBlocks` 和
`initialBlocks` 是一一对应的，不需要靠“玩家附近有黑曜石”猜测。

### 7.3 规范事件

```json
{
  "kind": "portal_frame",
  "complete": true,
  "material": "obsidian",
  "castFromRun": true,
  "frameBlocks": [[4, 100, 4, "obsidian"]],
  "initialBlocks": [[4, 100, 4, "air"]],
  "source": "server_world_readback"
}
```

```json
{
  "kind": "portal_ignited",
  "pos": [4, 101, 4],
  "portalBlocks": [[5, 100, 4], [5, 101, 4], [5, 102, 4]],
  "source": "server_world_readback"
}
```

```json
{
  "kind": "dimension_changed",
  "from": "minecraft:overworld",
  "to": "minecraft:the_nether",
  "entryPos": [5, 101, 4],
  "landingPos": [0.5, 100, 0.5],
  "source": "server_world_readback"
}
```

### 7.4 拒绝路径

- 起点已有 obsidian 或 nether_portal；
- 门框不完整，或 portal 内部不是 2x3；
- 有钻石镐/下界合金镐，或黑曜石来自外来物品；
- 只有 `lava_bucketed`/`enter_nether`，没有门框差分；
- 点火位置不在本局门框；
- 进入的是另一扇门；
- 下界落点不在预置平台。

### 7.5 集成边界

主对话需要在 `gateway.js` 保留 `interact` 的服务端 `before`/`after`/`above`/`used`
响应，或在 runner 中做铸造区区域差分；不要把 `place`/`use_item` 的请求体当成结果。
当前 `evaluator.js` 的 `SOURCE_RULES` 已允许
`portal_frame` / `portal_ignited` / `dimension_changed` 的 `server_world_readback`
来源；若额外新增 `block_placed` / `item_used` 事件 kind，再在 evaluator 增加对应来源规则。
当前 evaluator 的 `09` 判据已要求
`portal_frame {complete:true, material:'obsidian', castFromRun:true}`、
`portal_ignited`、`dimension`，所以只需把这三类真实事件接上，不能只依赖
`enter_nether`。在真实对局跑通前，09 必须保持 `unverified`。

## 8. 静态检查与未验收项

本轮已做：

- `node --check src/blaze-observer.js` 通过；
- `blazeDatapackFiles()` 生成的 8 个文件中的 JSON/McMeta 可 `JSON.parse`；
- 用真实 manifest + 模拟服务端回执验证了 2 个掉落实体、8 根计数、唯一 drop id 去重；
- 验证了 `evaluator.evaluate()` 对 8 根来源事件返回 `success`，对 4 根来源返回
  `unverified`；
- 验证了 `blaze_picked` 增量为 0 的“只从容器取出”场景会清空 pickup 事件，
  `pickupStatMismatch=credited`，observer 和 evaluator 都保持 `unverified`；
- 验证了掉落实体先出现、后被拾取而消失的路径会给出 `pickupProof:"entity_lifecycle"`；
- 验证了同一 `benchmark_drop_uuid` 被重新丢出成新 entity UUID 时会标记 `reissued`
  并拒绝计入，`credited=0`；
- 验证了 `requireTravel:true` 时安全落点在要塞 bounds 内会以
  `fortress_origin_inside_bounds` 拒绝初始化；
- 验证了 `evidence` push sink 收到带 `replace:true` 和稳定 `evidenceId` 的当前事件；
- 验证了真实 manifest 的 `fortress.bounds`、`fortress.blockSample`、
  `blazeArea` 能自动生成 nether_bricks 与 blaze spawner 两个 sentinel；
- 修正了 `Number(null)===0` 导致未传 `atMs` 被误当成 0 的时间缺陷；
- 只读检查了原版 loot table、advancement 和 loot function 注册表。

尚未验收：

- 未启动真实 1.21.11 服务端，未验证 datapack tick/load 实际加载；
- 未验证 `data modify entity @s Item.components...` 在真实 item entity 上的行为；
- 未验证 `execute store result ... run data get entity @s Item.count` 在真服把数量写入
  `benchmark_drop_count` 的行为；
- 未验证 RCON `data get entity <player> Inventory[...]` 的真实输出格式；
- 未验证 `scoreboard objectives add ... minecraft.killed:minecraft.blaze` 在真服的
  criterion 可用性和基线读数；
- 未验证 `minecraft.picked_up:minecraft.blaze_rod` 在真服的 criterion 可用性和
  拾取增量；若不可用，`prepare()` 会以 `pickup_objective_unavailable` 拒绝；
- 真实模板已存在（manifest `verified:true`，5 个 DIM-1 region 文件，842 chunks），
  但本轮没有把它复制进运行世界、没有启动服务端、没有真服对局；
- 未验证主对话把 `manifest.fortress.bounds` 覆盖到场景、把 datapack 写入每局世界
  副本，以及 tick/load tag 合并；
- 未接入 `live.js` / `gateway.js` / `evaluator.js` / catalog / README；
- 09 的 `portal-observer` 已存在，但本轮没有真服验收其水/熔岩/门框/点火/进入链；
- 共享依赖缓存（bundle repo）不进入世界 hash 是主对话存储改造的责任；本模块只保证
  datapack 写入每局世界副本。

如果真服上 `blaze_kills` 统计 objective 不可用，observer 会记
`kill_objective_unavailable` 并保持 `unverified`，即使背包里有带标记的棒也不会
擅自通过；主对话需要先修好服务端统计或显式调整这个 guard。

在这些项目真实跑通前，10_blaze_rods 只能是 `implemented` / `unverified`，不能写
`model_verified`。
