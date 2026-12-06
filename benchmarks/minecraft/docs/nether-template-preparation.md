# 真实下界要塞母版准备（10_blaze_rods）

日期：2026-11-14。范围：`src/nether-template.js`、`tools/prepare-nether-template.js`、本文档，以及 `tasks/template-requirements.json` 中 10 题相关状态。未修改 09 题条目，未修改 `live.js`、`gateway.js`、`evaluator.js`、`catalog.json`、`cairn-fork` 或 `mc-agent-api`。

## 结论

10 题现在有一份由真实服务端生成、由世界数据核实的要塞母版，不再以“缺模板”结束：

| 项目 | 值 |
|---|---|
| 母版 | `benchmarks/minecraft/templates/nether-fortress-1.21.11-20261114h/server` |
| 世界目录 | `.../nether-fortress-1.21.11-20261114h/server/nether-fortress-world` |
| manifest | `benchmarks/minecraft/templates/nether-fortress-1.21.11-20261114h/manifest.json` |
| 状态 | `verified: true` |
| 服务端 | Java 21 / Minecraft 1.21.11 / dataVersion 4671 |
| seed | `8962875482748590633`（level.dat 实际值一致） |
| templateHash | `117ad8d7b303089ebe56b051210190d14ee0da5d3f67f2b3d2bbca435be6a4ec` |
| templateHashScope | `world-directory-v1`（只哈希世界目录） |
| 要塞 start chunk | `[-9, -25]`，135 个结构 piece |
| 要塞完整范围 | `[-257,48,-457] .. [-33,77,-321]` |
| 安全起点 | `[-135.5, 74, -416.5]`，respawn `[-136, 74, -417]` |
| 自然烈焰人刷怪笼 | `[-146, 60, -398]`，`SpawnData.entity.id = minecraft:blaze` |
| 场景 bounds | `[-273,32,-473] .. [-17,93,-305]` |
| 共享依赖缓存 | `benchmarks/minecraft/.bundler-cache`（39 个 library jar + `versions/1.21.11`，不计入世界哈希） |
| 实际耗时 | 148,229 ms（180,000 ms 预算内，含首次 bundler 解包） |
| 清理 | 服务端退出，25566/25576 端口已释放，资源锁已释放 |

manifest 已用 `src/scene-admin.js` 的 `validateTemplate()` 做离线兼容检查：`templateHash` 与世界目录指纹一致，`verifyNetherTemplate` 返回的 origin/respawn 被正确套用。`ValidateTemplate` 只覆盖 `origin`/`respawn`，bounds 的覆盖方式见下文。新母版不复制 `server.jar`、`libraries` 或 `versions` 到母版目录，依赖统一由 bundler 从共享缓存读取。

## 工具与接口

### `tools/prepare-nether-template.js`

一次性、可重复执行的独立母版准备工具。默认值：

- Java：`local-test/runtime/jdk-21.0.13+9-jre/bin/java.exe`
- 服务端 jar：`local-test/server/server.jar`（bundler 内包含 1.21.11）
- 共享资源：`local-test/server`，只读取已接受的 `eula.txt`
- 共享依赖缓存：`benchmarks/minecraft/.bundler-cache`（可用 `--bundler-repo-dir` 覆盖）
- 输出：`benchmarks/minecraft/templates/<name>/`
- 端口：`127.0.0.1:25566`（游戏）与 `127.0.0.1:25576`（RCON）
- 墙钟预算：`<= 180000 ms`
- Java：`-XX:ActiveProcessorCount=2 -Xms512M -Xmx2G`

运行：

```powershell
node benchmarks/minecraft/tools/prepare-nether-template.js `
  --name nether-fortress-1.21.11-20261114h `
  --seed 8962875482748590633 `
  --budget-ms 180000 `
  --max-chunks 196
```

工具会：

1. 检查 Java/jar/EULA、端口空闲、资源锁；
2. 新建独立母版目录，只写入 EULA、`server.properties`、空 op/白名单文件，不复制 jar、依赖或旧世界；
3. 写入 `generate-structures=true`、`level-type=minecraft:flat`、`level-name=nether-fortress-world`、seed 与 loopback 端口；
4. 以 `-DbundlerRepoDir=<共享缓存> -jar local-test/server/server.jar nogui` 启动；bundler 首次把 `versions/` 与 `libraries/` 解包到共享缓存，之后所有母版/运行复用；
5. 在 `minecraft:the_nether` 执行 `locate structure minecraft:fortress`；
6. 对结构起点周围执行 `forceload`，`save-all flush`，然后直接解析 DIM-1 region 的原版 chunk NBT；
7. 从 `structures.starts` 读取真实要塞 piece 与完整范围，从 `block_entities` 读取真实刷怪笼；
8. 用 block-state 数据选择安全起点，并用服务端 `execute if block` 复核；
9. 停止服务端，只计算世界目录的 SHA-256（`templateHashScope=world-directory-v1`），写 manifest 与报告；
10. 退出前确认进程与端口清理。

`overworldLevelType=minecraft:flat` 只用于缩短启动时的主世界出生区生成。下界不是平坦世界，也没有复用旧 `generate-structures=false` 母版的 DIM-1 数据：DIM-1 是从零生成的真实下界，`generateStructures=true`，并已保存真实 fortress region 与结构起点数据。依赖缓存位于母版之外，且 `dependencyCache.hashed=false`，不会混入世界哈希。

### `src/nether-template.js`

纯逻辑模块，负责 NBT/Anvil 解析、结构起点读取、刷怪笼读取、安全起点选择、manifest 生成。核心接口：

```js
verifyNetherTemplate({
  command,      // async (text, {allowError, timeoutMs}) => string
  readBlock,    // async (dimension, [x,y,z]) => string | {name, source}
  call,         // 可选 async (route, body) => result；独立工具传 null
  evidence,     // (event) => canonicalEvent，工具负责补 runId/atMs/at
  deadline,
  worldDirectory,
  maxChunks,
})
```

返回：

```js
{
  ok, status, located, origin, respawn, bounds, sceneBounds, sentinelBlocks,
  fortress: {structure, chunk, pieceCount, pieceTypes, bounds, chunkCount, pregeneratedChunks, blockSample},
  blazeArea: {pos, entityIds, chunk, commandCheck, commandDataConfirmsBlaze, airCells},
  safeOrigin: {origin, respawn, feet, head, floor, air, commandCheck},
  regions, chunksLoaded, fortressChunkCount, pregeneratedFortressChunks
}
```

`sentinelBlocks` 是 3–5 个已确认的 `minecraft:nether_bricks` 位置：先在 region block-state 数据中选点，再逐点用 `execute if block` 复核；工具不会放置任何砖块。`sceneBounds` 与 `bounds` 在当前 manifest 中相同，都是场景 forceload/覆盖范围；`fortress.bounds` 是真实 structure piece 范围。

所有 evidence 事件都由 `createEvidenceRecorder()` 补上 `runId`、`atMs`、`at`，并带 `source`：

- `server_command`：`locate structure`、`forceload`、`save-all`、`execute if block`、`data get block`
- `server_world_readback`：DIM-1 region NBT 中的 `structures.starts`、`block_entities`、block states
- `local_file_read`：region 文件、`level.dat`
- `local_file_hash`：目录/region 的 SHA-256
- `local_process`：资源锁、进程启动/停止、清理

不会用请求体内容、时间接近或模型自报作为真值；事件来源只接受服务端命令响应或服务端世界数据。

### 可选 `call` 注入

独立准备工具不启动 `mc-agent-api`，因此 `call` 传 `null`。主对话已有 API 客户端时，可注入：

```js
const call = (route, body) => client.call(route, body);
```

当前模块只在 `call` 存在时尝试一次 `get_entities` 作为附加观察，不依赖它判定要塞真伪。

## manifest 与 `scene-admin.validateTemplate`

`manifest.json` 顶层字段：

```json
{
  "schemaVersion": 1,
  "verified": true,
  "status": "verified",
  "templateHash": "117ad8d7...a4ec",
  "templateHashScope": "world-directory-v1",
  "hashScope": "world",
  "templateDirectory": "D:\\...\\templates\\nether-fortress-1.21.11-20261114h\\server",
  "templateWorldDirectory": "D:\\...\\templates\\nether-fortress-1.21.11-20261114h\\server\\nether-fortress-world",
  "levelName": "nether-fortress-world",
  "structure": "minecraft:fortress",
  "dimension": "minecraft:the_nether",
  "origin": [-135.5, 74, -416.5],
  "respawn": [-136, 74, -417],
  "bounds": {"min": [-273,32,-473], "max": [-17,93,-305]},
  "sceneBounds": {"min": [-273,32,-473], "max": [-17,93,-305]},
  "fortress": {...},
  "blazeArea": {...},
  "safeOrigin": {...},
  "safeLanding": {"checked": true, "pos": [-135.5,74,-416.5], "feet": "minecraft:air", "floor": "minecraft:netherrack", "source": "server_world_readback"},
  "sentinelBlocks": [{"pos": [-142,52,-389], "name": "minecraft:nether_bricks", "dimension": "minecraft:the_nether", "commandCheck": true}, "..."],
  "dependencyCache": {"path": "D:\\...\\benchmarks\\minecraft\\.bundler-cache", "shared": true, "hashed": false},
  "server": {...},
  "regions": [...],
  "evidence": [...],
  "evidenceHash": "..."
}
```

`scene-admin.validateTemplate()` 对 `nether_fortress` 的检查是：

- `verified === true`
- `templateHash === fingerprint(templateWorldDirectory)`，也等价于 `fingerprint(path.join(templateDirectory, levelName))`
- `dimension` 映射为 `minecraft:the_nether`
- `templateDirectory/levelName` 下存在 `DIM-1/region/*.mca`
- `origin` 是 3 个有限数字

本 manifest 全部满足；离线检查已通过。`validateTemplate()` 只覆盖 `scenario.origin` 和 `scenario.respawn`，不会覆盖 `bounds`。主对话需要：

```js
import { applyManifestToScenario } from './nether-template.js';

await validateTemplate(scenario, config, templateHash, templateDirectory, levelName);
applyManifestToScenario(scenario, config.templateManifest.nether_fortress);
```

或者由公共层读取 `manifest.sceneBounds`（回退 `manifest.bounds`）并写入 `scenario.bounds`。在本 manifest 中，`sceneBounds` 覆盖完整要塞范围并额外留 16 格，chunk 数约 187，低于 `live.js` 的 256 chunk forceload 上限。若不应用 bounds，`nether.js` 当前的占位 bounds `[-256,0,-256]..[256,128,256]` 虽然包含要塞，但会把起点和验证范围写得过大；发布时应使用 manifest 的 `sceneBounds`。

`blaze-observer.js` 会把 `fortress.bounds` 当作真实 piece 范围，并用 `sentinelBlocks` / `blazeArea` 复核场景；`portal-observer.js` 要求 `source.bounds` 与 `manifest.bounds` 完全相等。因此共享层应把 `manifest.sceneBounds` 写入 `scenario.bounds`，并保持 `sceneBounds === bounds`（当前 manifest 已按此生成）。模板 origin 有意放在要塞内部的安全落点，`requireTravel` 应保持默认 `false`。

### 配置片段

`template-manifest.fragment.json` 已按 `config.templateManifest.nether_fortress` 生成：

```json
{
  "templateManifest": {
    "nether_fortress": { "...": "manifest.json 的内容" }
  }
}
```

把 `manifest` 对象合并进 `config.local.json` 的 `templateManifest.nether_fortress`，把 `templateDirectory` 指向 `.../server`，哈希时使用 `manifest.templateWorldDirectory`（或 `path.join(templateDirectory, levelName)`）。manifest 位于被哈希目录之外（`<name>/manifest.json` 对 `<name>/server/nether-fortress-world`），因此 `templateHash` 不会自引用。

运行时若要复用共享依赖缓存，启动 Java 时加：

```text
-DbundlerRepoDir=C:\path\to\HimahimaAgent\benchmarks\minecraft\.bundler-cache
```

这样 `server-template` 只需复制世界目录与 `eula.txt`/`server.properties`，不必每局复制 `libraries/` 与 `versions/`。

## 真值证据

成功运行的关键证据（完整列表见 `preparation-report.json` 与 manifest 的 `evidence`）：

| 证据 | 来源 | 值 |
|---|---|---|
| `locate structure` | 服务端命令 | `The nearest minecraft:fortress is at [-144, ~, -400] (425 blocks away)` |
| 结构起点 | DIM-1 chunk NBT `structures.starts` | `minecraft:fortress`，chunk `[-9,-25]`，135 pieces |
| 要塞方块 | region block states + `execute if block` | 5 个 `minecraft:nether_bricks` 哨兵，全部命令复核 true |
| 烈焰人刷怪笼 | region `block_entities` + `data get block` | `[-146,60,-398]`，`SpawnData.entity.id=minecraft:blaze`，命令复核 true |
| 刷怪空间 | region block states | 半径 4/3 内 209 个空气格，0 个危险方块 |
| 安全起点 | block states + `execute if block` | feet/head air、floor netherrack，140 空气格，0 危险 |
| 版本/seed | `level.dat` | 1.21.11 / 4671 / `8962875482748590633` |
| 世界目录哈希 | SHA-256（`world-directory-v1`） | `117ad8d7b303089ebe56b051210190d14ee0da5d3f67f2b3d2bbca435be6a4ec` |
| 共享依赖缓存 | 服务端 bundler 解包 | `.bundler-cache`，39 个 library jar，`hashed=false` |

没有摆放下界砖、刷怪笼或召唤烈焰人来冒充要塞。要塞由真实结构生成产生；哨兵方块只在已加载的 region block-state 中选点并用 `execute if block` 复核；刷怪笼来自 region 的 `block_entities`，并由 `data get block` 返回的 `SpawnData` 复核；`locate structure` 与结构起点数据相互独立。

## 预生成范围

成功运行只对结构起点周围 9 个 chunk 执行了 forceload 与保存，因此：

- 完整要塞范围与 135 个 piece 来自 `structures.starts`，已写入 manifest；
- 该范围内实际已预生成 49 个 fortress chunk；
- 其余 fortress chunk 未预生成，运行时会由服务端按需生成；
- 模板已包含真实 fortress start、nether bricks 与至少一个真实 blaze 刷怪笼，满足任务 10 的“真实要塞 + 自然 blaze 区域”前置。

这样做的原因是 180 秒墙钟预算：本次启动、首次 bundler 解包、结构加载与验证合计 148 秒，若强制作完全部 135 个 fortress chunk 会挤掉安全起点、哈希与清理时间。若后续需要完全预生成，可在预算外单独运行工具并提高 `--max-chunks`，或让主对话在任务准备阶段 forceload `manifest.sceneBounds`；当前 manifest 已记录完整范围。

## 失败证据与有界行为

按用户要求，失败不循环无界重试。实际服务端尝试的失败产物保留在 `templates/` 下：

| 目录 | 结果 | 清理 |
|---|---|---|
| `nether-fortress-1.21.11-20261114d` | `server_ready_timeout`（旧 90 秒 RCON 窗口不足） | 进程退出、端口释放 |
| `nether-fortress-1.21.11-20261114e` | `region_invalid_header`（读到 `save-all flush` 期间的部分 region） | 进程退出、端口释放 |
| `nether-fortress-1.21.11-20261114f` | `blaze_area_not_found`（刷怪笼方块短 ID 写成了 `mob_spawner`；region 中实际已有两个 blaze 刷怪笼） | 进程退出、端口释放 |

这些失败目录里的 manifest 均为 `verified: false`，不会被误用。对应修复：

- RCON 连接窗口改为 120 秒，并保留 20 秒给验证；
- region 读取跳过 0 字节/未完成文件并重试；
- 刷怪笼方块使用 `minecraft:spawner`，block entity 仍为 `minecraft:mob_spawner`；
- `locate` 解析修正为读取第 3 个坐标组，而不是把 distance 当作 z。

本次 `h` 的第一次调用在沙箱内被共享资源锁的进程启动校验拒绝（`unable to validate resource-lock owner process start`），没有启动服务端；提权后同一命令完成。该空输出目录已删除，不作为模板证据保留。

`applyLowImpactNodeScheduling()` 在受限环境返回 EPERM；工具记录该警告但继续，Java 仍由 `-XX:ActiveProcessorCount=2 -Xmx2G` 限制。成功运行的 evidence 中保留了这条记录。

## 未验收部分

- `10_blaze_rods` 尚未做模型真服跑分；本母版只完成 `templateRequirements.nether_fortress`。
- `blaze_drop_accounting` 仍是 `unverified`：`gateway.js` 尚未记录每次烈焰人击杀与每次烈焰棒拾取的配对，最终背包 8 根不能单独证明“本局击杀掉落”。
- 09 的浇筑来源链不在本次范围；`template-requirements.json` 中 09 条目未改。
- 主对话仍需把 manifest 合并进 `config.local.json`，并在场景层应用 `sceneBounds`；本次未改公共文件。
- 旧的 `g` 模板仍按 legacy 全 `server` 目录哈希记录；`live.js` 对旧 manifest 做兼容时需额外计算一次 legacy full server hash。新 `h` 模板只使用 `world-directory-v1`。
- 运行时若服务端在任务期间重新生成未预生成的 fortress chunk，可能产生额外准备耗时；该耗时按现有 runner 规则不计入任务时钟，但应在试跑报告中单列。

## 已做的检查

- `node --check`：`src/nether-template.js`、`tools/prepare-nether-template.js` 通过。
- 用现有 `world/region/r.0.0.mca` 验证 NBT/Anvil 解析、block-state 解码、`level.dat` seed/version 读取。
- 用真实 1.21.11 服务端完成一次有界准备：`locate`、forceload、save、region NBT、`data get block`、安全起点、哈希、清理。
- `validateTemplate()` 离线兼容检查通过：manifest hash 与世界目录指纹一致，origin/respawn 正确套用。
- `portal-observer.validateFortressManifest()` 离线检查：`ok=true`、`reasons=[]`、`warnings=[]`。
- 退出后检查：无 Java 进程、25566/25576 无监听、无资源锁文件；manifest 的 `cleanup.ok=true`、`portsFree=true`。
