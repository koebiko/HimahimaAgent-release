# 三种动作接口共用控制器

当前实现状态：代码接口与必要检查已完成，尚未启动三组真服模型对照。现有远端运行不修改，历史api-model与旧Cairn成绩不能直接作为新三组结果。

## 控制变量

三组均走 api-model 的 runApiAgent，控制器版本 shared-decision-loop-v2：同一模型请求包装、单次决策、默认status/inventory/get_entities/find_blocks(radius 16, 无types按名汇总)观察、12条历史、截止与调用预算、M7配置、动作前后记录和独立裁判。以 actionInterface=raw / skills / mixed 仅改变模型可选执行接口及其描述。原cairn入口仍保留作历史入口，不属于此次公平对照三组。

接口菜单差异导致提示token数不同，这是接口本身的成本，应实测，不通过补无关文字凑成相同长度。输入裁剪未混入此次修改。

知识量差异同样披露为接口固有成本（2026-11-15裁定）：技能描述内嵌工具层级前置、矿脉Y区间、配方产出语义等策略性说明（cairn-fork/src/skills/schema.js），raw描述仅含机械参数用法。本实验不剥离技能描述中的攻略内容，也不为raw组补齐等价知识；解释三组成绩差异时须承认该知识量混杂，不能将差异全部归因于接口抽象层级。各组system prompt的token数与知识内容差异应实测报告。

观察策略修订（2026-11-15代码审查后裁定，v1→v2）：v1实现中mining技能返回值内嵌整套Cairn快照（steps[].state及错误details），技能组因此免费获得默认观察之外的nearbyBlocks等信息，违反"技能整套快照不进历史"。处理为三组对称增强：默认观察加入与Cairn快照nearbyBlocks同源同参的find_blocks(radius 16, 无types，返回按名count/nearest汇总)，三组每轮免费获得同样的周围方块信息；同时executeDecision递归剥离steps与error.details中的快照（按position+inventory+nearbyBlocks+http签名识别），紧凑操作结果保留。v1观察策略下的任何运行不得与v2混比，三组基线需重跑。

## 观察与执行

观察通道五个只读接口在三组均可选择：status、inventory、get_entities、find_blocks、get_block。其中status/inventory/get_entities(radius 32)/find_blocks(radius 16, 无types汇总)为每轮默认观察，三组一致；模型输出 {kind:"observation",route,args} 的额外查询（如更大半径或指定类型的find_blocks）仍消耗一次模型决策，结果进入同样的历史。不存在一组免费多查而另一组付费查询的特殊路径。

执行通道：raw允许原始API动作；skills仅允许模型可调用的Cairn技能；mixed允许两者。分别输出 {kind:"raw",route,args} 或 {kind:"skill",skill,params}。执行器按实际白名单分类，不能通过把dig标成observation绕过限制。观察型技能observe不放入菜单，避免只给技能组额外整套快照；runtime-only技能也不给模型。

window/view会打开窗口/占动作锁，不属于只读观察白名单，保留为执行能力。它与look/posture一样不因为名字像观察就拥有观察权限。技能内部仍可调用window/view和其他底层API；限制针对模型选择的工具，不能禁止实现技能所需的底层调用。日志区分模型选择类型、决策ID、动作ID和内部技能API轨迹。

高层动作直接调用executePlan执行单个经schema验证的技能，不调用旧planner/replanner，不接旧pursue恢复循环。技能最终整套快照不额外送进模型历史，共享循环负责下一次观察。技能的操作结果、内置搜索和前置校验属于该技能语义，保留并计入执行时间与API开销；并非声称每个技能内部与一个原子动作等价。

统一控制器下高层运行时额外后台轮询关闭，M7边界策略由共享循环统一控制。技能每个占锁API调用上限30秒，技能整体仍受原任务剩余时间限制；原始动作单次上限同为30秒。技能自身的有界时限仍有效。建议首轮配置m7={}，将M7改动与动作接口的对照分开。

## 首轮共同覆盖题

| 题 | 原始动作可表达 | 高层技能可表达 | 资格边界 |
|---|---|---|---|
| 07铁镐 | 搜索、移动、挖掘、合成、窗口冶炼 | collect/goto/craft/place/smelt/equip或工具发展技能 | 空包全链，不能预置解题材料；新控制器尚未整题复验 |
| 08钻石 | 搜索、导航、挖掘与拾取 | goto/collect、必要时excavate_shaft | 必须实际挖矿拾取；可表达不代表导航能成功 |
| 13工坊 | 查找设施、移动、窗口冶炼、合成 | goto/smelt/craft | 保留指定高炉产出与实际合成证据 |

02含动物交互/击杀；01/05/06/15为战斗；09含水熔岩浇筑；10含战斗；12含交易。当前高层词表缺少对应完整能力，均不纳入首轮共同覆盖题。三个任务不是整个比赛能力的代表样本，只能支持相应资源/设施任务上的对照结论。

CLI使用同一配置、同一api-model入口，仅改开关，例如：

    node benchmarks/minecraft/cli.js --live --tasks 07_iron_pickaxe,08_diamond,13_workshop --agents api-model --action-interface raw --config <same-config.json>

依次替换raw为skills/mixed，全部串行。上例说明入口，不表示已执行；各组冻结自己的代码、模型与环境身份。

检查：必要检查验证观察权限一致、运行时技能与observe禁止、不能伪装观察执行动作、单技能执行不额外调用规划器、三组首轮输入状态完全一致（默认四连观察）、mining快照脱敏（含嵌套与错误路径）、null决策不崩溃。v2修改后全部检查需重新运行确认，本文件不声称已通过；检查通过不作为真实任务通过证据。
