# 运行时间和数据保存

2026-11-14。目标是保持逐局世界隔离，同时共用程序、保存完整模型输入与实际代码。下面明确区分已接入、离线检查和仍待实测的部分。

## 已接入的存储结构

```text
benchmarks/minecraft/
  .bundler-cache/                    # Java bundler 共用 libraries/versions
  artifacts/
    code/<source-sha256>.json.gz      # 同一源码内容只保存一次
  runtime/<run-id>/
    <level-name>/                    # 本局可写的独立世界副本
    server.properties, eula.txt      # 必需配置；口令本局生成
    agent-report.json                # 简短工作进程状态和调用统计
    model-io.jsonl.gz                 # 完整请求、响应、动作开始/结束
    logs/                            # 服务端自身日志
  reports/<batch-id>/
    <run-id>.json.gz                 # 压缩报告，证据只存一份
    summary.json
```

Java/JAR、Node、API源码、Cairn源码及安装依赖使用原位置。Java bundler 使用本地 JAR 中实际支持的 `-DbundlerRepoDir`，默认与母版准备工具共用 .bundler-cache，也可用 bundlerRepoDir 指定位置；bundler 校验依赖内容，报告另记录实际服务端 JAR 哈希。不再把 libraries、versions、旧日志复制到每局。世界仍做真实复制，禁止链接到母版；先计算世界哈希，复制后核对副本哈希。旧外部模板清单若使用完整服务端目录哈希，兼容时额外计算一次旧哈希；新模板使用 `templateHashScope: world-directory-v1`。

不会改写或删除旧实验。当前仍保留每局结束世界，后续可依据审查需要增加“失败保留完整世界，成功只留轨迹/终态”的显式保存策略。世界 region 文件本身已有压缩，不应假设再 gzip 能缩小很多。

## 完整模型输入和参数

worker 在调用 SDK `chat.completions.create` 前，同步追加实际 JSON 请求体，包含完整 messages（系统提示、任务、观察、历史）及 model、temperature、max_tokens、reasoning_effort 等实际发送字段。响应按 callId 配对，保存完整 SDK JSON 响应和耗时；请求失败也有事件。SDK 身份验证头、API key 和整个 .env 不写入日志。

参数是实验条件，不要求再调一轮参数。例如 temperature 改变输出随机性；reasoning_effort 改变推理预算；max_tokens 限制单次输出；maxModelCalls 和任务时间限制总机会。遗漏字段代表未显式发送，不能猜测供应商默认值。相同参数也不能保证云端模型逐字复现。

运行时保留可读 JSONL，每次只追加一条；结束并确认 worker 停止后压缩，解压校验一致才移除原 JSONL。进程被裁判提前结束时，摘要标为 stopped_by_evaluator，并记录裁判结果；其他提前停止标为 stopped_by_runner。未写最终回执不会自动变成 ok:false；未完成的调用/动作可以从请求与动作开始事件查明。

## 代码版本

保存 Git HEAD，以及实际源码、题目定义和依赖锁文件的内容快照，包含未提交改动。快照内容寻址，不同运行引用同一哈希，不重复打包。覆盖 benchmark 执行代码、Cairn src/scripts、API src 与相应 package/lock 文件；排除 .env、密钥文件、node_modules 和历史运行数据。快照使用 JSON 中的 base64 文件字典再 gzip，避免引入新的归档依赖。

运行前后各检查一次，报告的 codeUnchangedDuringRun=false 表示期间源码有改动，不能当作固定代码版本的干净对照。没有用 Git HEAD 代替脏工作区内容。报告另记录 Node 版本、服务端 JAR 哈希、Java 启动文件哈希、JVM限制、世界哈希、实际任务定义和预算。锁文件描述依赖版本；不包含安装目录或完整 JRE 镜像。

分享一局实验需要一并提供报告、对应 runtime 轨迹和所引用的 code 快照，单独拿报告不能恢复全部模型输入。旧实验未保存的输入无法补造。

## 计时与检查结果

新 diagnostics.phasesMs 分别记录世界哈希/复制/校验、程序身份、启动配置、Java到RCON就绪、API到ready、场景部署校验、worker停止、动作排空冻结、服务关闭、日志压缩；代码归档另存 provenanceMs，不混入任务解题时间。

diagnostics.processTimings 还逐进程细分 spawn、资源锁登记、等待退出、资源锁注销，便于定位 Windows 进程身份检查的开销；保留原锁协议与身份校验。

离线检查（没有调用模型、没有启动游戏）：

| 检查 | 实测 |
|---|---:|
| 现有世界复制并双端哈希校验 | 110.7 ms |
| 检查副本总大小（包括检查产物） | 6,078,376 bytes |
| 历史骷髅题报告原大小 | 49,751 bytes |
| 证据去重并压缩后 | 3,492 bytes |
| 当时源码快照（195文件，一份共享） | 1,151,937 bytes |
| 源码快照生成与Git版本读取 | 约182 ms |

已检查：修改副本不会影响母版；完整请求中文/换行可原样读回；请求与响应配对；报告解压恢复后的逐次证据与原报告相同；归档包含实际 worker 源码，未包含 .env。已有13项核心/场景检查通过，未新增大套回归测试。

历史骷髅题整局目录约65.22 MiB，其中 libraries/versions 约59.37 MiB；去掉这部分重复副本后约5.85 MiB/局，另加可变的完整模型轨迹和共享代码快照。该数值是历史文件审计和离线复制检查，不是新模型局的测量。

完整启动与清理的优化效果仍需真服测量。世界复制此次只需约0.11秒，更应依据新计时检查 Windows 进程登记、JVM冷启动、API登录与场景逐条部署的成本。当前没有改动现有资源锁策略，也没有复用可写世界或常驻Java进程。常驻服务可进一步减少冷启动，但须先实现经校验的世界/玩家/事件/会话重置，避免上一题状态污染下一题；这不属于本轮已完成内容。

## 接入后的真实模型验证

随后完成一局最多2次调用、90秒任务预算的真实模型检查，报告：

`reports/5fc10148-c089-4864-9bff-1431e4c5f67b/4c2c0da4-3ec2-47bd-a222-72c413b0a816.json.gz`

api-model 从 .env 使用 deepseek-2/deepseek-flash、reasoning_effort=low；实际请求 temperature=0.2、max_tokens=1024。服务端指定目标击杀判定 success，safeToContinue=true；任务完成8.45秒，准备76.07秒，清理13.97秒，总计98.49秒。运行前后代码哈希相同。首次沙箱启动未进入游戏，随后通过现有资源锁提权运行完成；没有绕过锁。

| 分项 | 实测 |
|---|---:|
| 世界哈希、复制、副本校验 | 0.095秒 |
| Java启动至RCON就绪（包括登记，部分时间重叠） | 60.963秒 |
| API启动至玩家ready（包括登记） | 12.648秒 |
| 场景部署与校验 | 2.278秒 |
| server / API / worker资源锁登记 | 10.529 / 2.928 / 3.077秒 |
| server / API / worker资源锁注销 | 2.769 / 2.820 / 3.102秒 |
| 整局runtime目录 | 6,071,037 bytes |
| 压缩报告 | 4,888 bytes |
| 完整模型轨迹，压缩前 / 后 | 8,169 / 2,314 bytes |

轨迹确有2个完整请求和2个响应，两次请求均保存系统消息和完整用户消息；worker摘要为 stopped_by_evaluator，不再留下误导性的初始 ok:false。没有每局 libraries/versions。源码快照为 artifacts/code/11ae07fee05bccb1c3368b672d6a265572798584689b371461986cfdc6325e79.json.gz。

包含报告与summary约5.80 MiB/局，相比旧局65.22 MiB约减少91%；共享依赖和每个独特源码版本的归档另计。准备时间从历史83.31秒到本次76.07秒，只有各一次且存在缓存、机器负载等混杂，不能据此宣称稳定加速8.7%。确定结论是复制成本很小、启动成本占主导。下一轮应以常驻服务的正确重置、进程身份查询成本为优化目标，之后再做受控前后比较。
