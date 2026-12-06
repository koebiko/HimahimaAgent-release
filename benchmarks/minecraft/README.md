# Minecraft 自动基准

任务及其验收条件见[任务目录](tasks/catalog.json)。`api-model` 支持 `--action-interface raw|skills|mixed`。运行器按局复制世界，在独立的临时服务器上检查起点、记录服务端证据并判定结果。

## 离线检查

在仓库根目录安装 `cairn-fork` 依赖后运行：

```sh
node benchmarks/minecraft/cli.js --list
node benchmarks/minecraft/cli.js --plan --tasks 07_iron_pickaxe,13_workshop --instances default,mirror --agents cairn,script --repeats 2
npm --prefix benchmarks/minecraft test
```

## 本地实机配置

把 [config.example.json](config.example.json) 复制为 `config.local.json`，填入 Java 21、Minecraft 1.21.11 服务端 JAR、已正常关闭的服务端母版目录。需要本地游戏 API 时，将兼容的 `mc-agent-api` 放在仓库根目录的同名目录，安装它的依赖。异步 dispatcher 集成测试使用 `1.3.27`。

`10_blaze_rods` 可以使用本仓库的下界要塞母版和校验清单。接受 Minecraft EULA 后，按需将母版服务端目录中的 `eula.txt` 改为 `eula=true`，再在 `taskTemplates` 中配置。运行器会拒绝缺少必要结构证据的母版。[要塞配置说明](docs/nether-template-preparation.md)

```sh
node benchmarks/minecraft/cli.js --live --tasks 13_workshop --agents script --config benchmarks/minecraft/config.local.json
node benchmarks/minecraft/cli.js --live --agents api-model --action-interface mixed --tasks 07_iron_pickaxe --config benchmarks/minecraft/config.local.json
```

第一条使用固定技能序列。第二条从 `cairn-fork/.env` 或环境变量读取模型连接信息，并调用模型选择动作。

对已有外部 API 运行实验时，在 `cairn-fork/.env` 或环境变量里填写 `MC_AGENT_URL`、`MC_AGENT_USERNAME` 和 `MC_AGENT_PASSWORD`，使用 [实验配置示例](../../experiments/competition-local-smoke-15m.json)。代理工具 `tools/api-bridge.mjs` 的上游使用 `--target` 或 `MC_AGENT_BRIDGE_TARGET` 配置，转发时保留请求路径。

每次运行的世界副本、轨迹、日志和报告保存在本地忽略的 `runtime/`、`reports/` 和 `artifacts/` 目录。计分数据由有权限的使用者本地提供。默认只验证任务和游戏里的成就事件。
