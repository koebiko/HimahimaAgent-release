# HimahimaAgent

Minecraft Java Edition 的 AI Agent 和自动评测工具。控制器支持 `raw`（原始 API）、`skills`（Cairn 高层技能）和 `mixed`（两者同时暴露）。

## 本地运行

需要 Node.js 22 或更新版本。从仓库根目录安装依赖、查看任务、预览实验和运行基准测试：

```sh
npm --prefix cairn-fork ci
node benchmarks/minecraft/cli.js --list
node benchmarks/minecraft/experiments.js plan --spec experiments/iron-pickaxe-10-seeds.json
npm --prefix benchmarks/minecraft test
```

列任务、预览实验和离线测试无需启动 Minecraft 或连接模型。实机评测请按[本地基准配置](benchmarks/minecraft/README.md)准备 Java 21、Minecraft 服务端、世界母版及兼容的游戏 API。外部游戏 API 的连接参数见 [Cairn 环境变量示例](cairn-fork/.env.example)。

代码许可见 [AGPL-3.0](LICENSE)。导入的 Odyssey 技能资料附有 [MIT 许可](cairn-fork/src/competition/task-engine/odyssey-import/LICENSE-MIT)。
