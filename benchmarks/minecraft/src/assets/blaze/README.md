# Blaze provenance datapack template

本目录是 10_blaze_rods 的服务端来源证明模板。`src/blaze-observer.js` 的
`blazeDatapackFiles({runId, player})` 是权威生成器；本目录用于人工审阅和手工安装。

- `__RUN_ID__` 必须替换为本局 runId，且与 observer 的 `runId` 完全一致。
- `__PLAYER__` 必须替换为被测玩家名，默认 `Skill_Agent`。
- 合并进已有 `benchmark` datapack 时，不要覆盖已有的 `pack.mcmeta`；若已有
  `data/minecraft/tags/function/tick.json` 或 `load.json`，应合并 `values` 而不是覆盖。
- 优先在服务端启动前写入**每局世界副本**的 `<level>/datapacks/benchmark/`。不要写入
  模板世界目录；`libraries`/`versions`/bundle repo 由共享缓存复用，不进入世界 hash。
- 该模板覆盖原版 `minecraft:entities/blaze` 战利品表，保留 `killed_by_player`
  条件和原版 0..1 + looting 掉落，只增加来源标记。
- 战利品表先写入 `benchmark_registered:"no"`。tick 函数只给仍为 `"no"` 的
  新掉落实体分配唯一 id 并改为 `"yes"`；玩家丢弃再捡起时已经是 `"yes"`，
  不会被当成新击杀掉落。
- 注册掉落时同时写入 `benchmark_drop_count`（item entity 当前堆叠数量）。observer
  用它在背包读回时截断同一 drop id 的总数，防止拆分/复制放大来源计数。
- `load.mcfunction` 还创建 `blaze_picked`（`minecraft.picked_up:minecraft.blaze_rod`）。
  observer 要求该统计增量不小于 credited，拒绝只从容器取出、漏斗转移或复制得到的棒。
- `benchmark:blaze/tick` 必须进入 tick tag，才能在物品被拾取前完成注册。observer
  每轮还会直接调用一次该函数补扫；但极快拾取仍依赖 tick tag 正确合并。
- 未在真实 1.21.11 服务端运行过。真服验收前，10_blaze_rods 不能标记为
  `model_verified`。
