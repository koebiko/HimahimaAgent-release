# MCU / MCU-Turbo 新增候选实例

日期：2026-11-14  
范围：在 [shortlist](benchmark-instance-shortlist-2026-11-14.md) 已列的骷髅战、床、铁镐/采铁、熔炉/烤肉剪羊毛和烈焰棒等目标之外，筛选 MCU-Turbo 中可复用的其他实例。下面六题均已打开原始 YAML；原子任务另检查了对应 criteria 文件（酿造例外，仓库中未找到同 ID criteria）。本轮不运行游戏，也不移植/估算像素控制器。

## 核查口径

MCU 的 `run_task.py` 对每个配置跑两轮，每轮循环 600 次 `env.step`，录像 30 FPS；这是脚本的**环境动作步数**，不是游戏 tick 或现实分钟。配置没有各自的 wall-clock 上限。下表分钟数是面向赛事 API 的建议档位推测，全部未测；移植后要重新计时。[原始 runner](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/run_task.py)

MCU 的原子 criteria 是视频 VLM 的自然语言评分提示，不是游戏服务器上的可执行验收断言。下表分别写原评测描述和建议的服务器谓词。其 `base` 默认展开的出生点、难度、游戏规则及底层地形本轮未能从配置确认，均不推断。复用成本等级只看场景 fixture 与验收迁移：A 少改，B 需调整场景/判据，C 不适用；不含控制器。

## 六个新增目标候选

| 目标 / 原始实例 | 原始初始化与实际工作 | 原验收 / 实际预算 | 对应能力与游戏进度 | 建议赛事起点、微调、级别 |
|---|---|---|---|---|
| **建造并点燃下界传送门** `build_nether_portal` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/build_nether_portal.yaml) · [criteria](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/auto_eval/criteria_files/build_nether_portal.txt) | 给玩家黑曜石 **14** 和打火石；在旁用 `setblock` 只放好一段 **3 格高的竖框**，不是完整门户。玩家还要补齐黑曜石矩形框并点燃。框架的另一边和完整框都不是初始成品。 | VLM 要求有黑曜石框（criteria 写至少 4×5）并以打火石等方式点燃。原题没有要求穿越。原 runner 是 **2×600 `env.step`**、30 FPS 录制；无分钟上限。建议 **5–10 分钟（未测）**。 | 门户建造与点火。若加入进入下界的服务器事件，可触发 **We Need to Go Deeper**；原题只建/点燃门户时不保证该 advancement。[进度条件](https://minecraft.wiki/w/Nether) | 平坦安全区，给 14 黑曜石、1 打火石，预放三格框边；要求完成框、点燃并穿越到安全的下界落点。服务器记框架方块、点火、维度切换三个事件。**A**：只需少量方块/玩家库存初始化；新增验收事件工作明确。
| **将小麦种到耕地上** `plant_wheats` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/plant_wheats.yaml) · [criteria](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/auto_eval/criteria_files/plant_wheats.txt) | 给小麦种子 **64**、铁锄、水桶；`fill` 在玩家旁生成 **4×4 已耕地**。没有给小麦成品；玩家需要把种子实际种下。但耕地已处理，故不要求锄地，也不要求收集种子或水源。 | VLM 要求种子落到准备好的土壤；criteria 还提到近水/生长，但 YAML 目标文本是“Plant wheat seeds in tilled soil”，没有量化要种几格或等待成熟。建议验收至少记录一格 wheat crop 被玩家种植；若连到 advancement，**A Seedy Place** 可用种植小麦种子验证，具体判据见[指南](https://minecraft.wiki/w/Tutorial%3AAdvancement_guide/Husbandry_tab)。原 runner **2×600 env.step**；建议 **3–8 分钟（未测）**。 | 农耕、种子与耕地交互；可作为 Husbandry 进度的早期局部题。它不是完整农场或成熟作物收割任务。 | 保留种子、铁锄和水桶；把一部分土改成普通土，既允许直接种在现成耕地，也留出自行锄地选择；设定最少种植数并以 server crop placement 事件计分。若本题只测 advancement，可缩为一颗种子并立即验收。**B**：需要把预耕地比例、种植数和是否等待生长定义清楚。
| **用钓竿钩住牛** `hook_a_cow_using_fishing_rod` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/hook_a_cow_using_fishing_rod.yaml) · [criteria](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/auto_eval/criteria_files/hook_a_cow_using_fishing_rod.txt) | 在玩家旁约 `(2,0,1)` 召唤牛；旧命令把钓竿放主手、另给钓竿 **2** 和胡萝卜 **5**，设白天。牛和钓竿都已提供；目标不是钓鱼取鱼，也无需采集鱼饵。玩家须对牛抛竿并实际钩中。 | VLM 标准要求装备钓竿、瞄准牛并成功钩住。目标数量/保持牵引时长均未定义。建议用实体钓钩命中并连接到指定牛 UUID 作为服务器判据。原 runner **2×600 env.step**；建议 **3–8 分钟（未测）**。 | 钓竿抛投、瞄准移动目标、实体交互控制；**不等同 Fishy Business（用钓竿钓到鱼）**，也不对应一个直接的原版 advancement。[Advancement 列表](https://minecraft.wiki/w/Advancements) | 固定牛的 UUID，置于近处开放围栏/小障碍另一侧，给一根可用钓竿；判据要求钩中指定牛并保持牵引短暂时间，排除只抛竿或钩到地形。可用 5–8 格距离留下瞄准工作。**A**：牛、钓竿和坐标可直接初始化；需实现短暂钩中事件判定。若赛事要测真正钓鱼，应另找钓鱼实例或自建 catch-fish 任务，不能改称此题。
| **弓箭射中幻翼** `shoot_phantom` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/shoot_phantom.yaml) · [criteria](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/auto_eval/criteria_files/shoot_phantom.txt) | 给弓和箭 **16**，设夜晚，在玩家旁召唤 **1 只幻翼**。没有给击杀掉落物；需要实际瞄准并射击目标。初始高度/飞行路线没有在 YAML 内固定。 | 原 criteria 要求识别幻翼、装备弓/弩并**成功射中**，没有明确要求杀死。服务器应记玩家对指定幻翼的 projectile hit；若用于成就分，建议将完成条件改为击杀事件。原 runner **2×600 env.step**；建议 **3–8 分钟（未测）**。 | 远程瞄准、移动空中目标、弹药管理；若改为击杀，可同时触发 **Monster Hunter**（幻翼在敌对生物进度目标内）。[敌对生物进度](https://minecraft.wiki/w/Mobs) | 夜间开阔小场地，弓箭预置，幻翼按固定高度/轨迹生成；不预先造成伤害，要求玩家自己命中并击杀指定实体。记录命中、击杀、箭耗和超时。**A**：只需一实体和几项物资；将 VLM 的“射中”收紧成赛事需要的服务器击杀谓词。
| **举盾挡住来袭攻击** `use_shield` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/use_shield.yaml) · [criteria](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/auto_eval/criteria_files/use_shield.txt) | 给盾牌、石剑、木板 **20**、木棍 **10**，旁边召唤 **1 只僵尸**。盾已给，板/棍多余；目标是装备副手并成功挡攻击，不是制作盾牌。实体是近战僵尸。 | criteria 要求交互、把盾放副手并成功挡一次攻击；它未要求记录伤害减免。原 runner **2×600 env.step**；建议 **3–8 分钟（未测）**。若保留僵尸，只测 melee block；原版 **Not Today, Thank You** 要求盾挡投射物，所以这套配置**不能保证**获得该 advancement。[盾牌进度](https://minecraft.wiki/w/Shield) | 防御装备切换、攻击时机判断、近战防守。与骷髅击杀题目标能力不同，但可和远程/箭矢防御形成一个后续成就分支。 | 沿用盾和安全装备，改用固定距离的骷髅射手或受控箭矢源；验收 shield offhand 且盾成功阻挡一次 projectile，记录盾耐久/伤害事件。这样与 `Not Today, Thank You` 对齐，且任务目标仍是防御而非杀骷髅。**B**：fixture 需从僵尸近战改为可复现的投射物攻击，并新增服务器阻挡事件。
| **酿造抗火药水** `brew_potion_of_fire_resistance` · [Simple YAML](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/brew_potion_of_fire_resistance.yaml) | 给酿造台、**水瓶 3、下界疣 5、岩浆膏 5、烈焰粉 5**，另给花盆和红色染料。目标 potion 成品没有预给；要把水瓶变成粗制药水，再用岩浆膏完成抗火药水。下界疣/岩浆膏/燃料均已给，采集和杀烈焰人步骤被隔离掉。 | YAML 写“brew a potion of fire resistance”；thinking 也写明水瓶、下界疣、岩浆膏与酿造台。**未找到对应 `brew_potion_of_fire_resistance.txt` criteria 文件**，验收需由赛事新增：玩家从酿造台取出 Fire Resistance potion，不能只检查原料库存。runner **2×600 env.step**；建议 **5–10 分钟（未测）**。 | 酿造配方/顺序/燃料管理，作为进入下界前的准备能力。取出任何新酿药水都对应 **Local Brewery**，指定效果应另检查 potion NBT/effect。[酿造进度条件](https://minecraft.wiki/w/Brewing_stand) | 固定 Overworld 酿造角，给酿造台、规定数量的水瓶/下界疣/岩浆膏/烈焰粉；移除花盆和红染料这类无关噪声。验收新取出的抗火药水，并可要求饮用后验证效果以连到下界准备。**A**：原配方资源和设施可少量翻译；需要新增药水效果与取得事件判据。

## 对 shortlist 的增量判断

这六项都对应不同的真实游戏工作，能补入现有核心组的门户/下界准备、作物、钓竿实体交互、远程作战、盾牌防御和酿造能力。合理预置工具、材料与实体没有成为排除条件；需要剔除的是“把目标成品直接给出”或“验收没有确认实际动作”的情况。本组中 portal 只预放半边框、种子/钓竿/盾牌/弓箭/药水原料均未预成目标结果。

建议先纳入门户、抗火药水、盾挡投射物、种麦、幻翼射击/击杀；钓竿钩牛可作为动物交互替补。它们偏向数分钟原子/局部任务，并不自然拉长到 20–40 分钟；若原始运行很快，应按实际观测归短任务，不能延长空等凑时长。组合长任务仍由 shortlist 里的连续目标链承担。

MCU-Turbo 的已检查任务目录没有找到“繁殖一对动物/育成幼体”的直接实例；`hook_a_cow_using_fishing_rod` 只是钓竿命中实体，不能替代动物繁殖任务。本轮也没有找到以钓竿钓起鱼的原子任务，因此没有把钓牛写成钓鱼进度。繁殖和真正钓鱼仍需另找公开配置或新建场景。

## 未核实与复现边界

- 表中列出的 task ID 是 MCU 配置文件名；仓库没有给这些文件分配额外数字 ID。
- `base` 默认世界、MCU 所用服务端版本、每个动作步对应多少仿真帧、实际墙钟时间、组合任务的验证器和统一计分均未在本轮确认。
- 建议时间及赛事微调效果都未实测；赛事需固定 seed/世界状态，再用结构化 API 试跑并记录动作/墙钟时间。
- 适配 Java 1.21.11 时只把原命令翻译到管理员侧 fixture 初始化器；旧式 `/replaceitem` 等命令不应原样传给游戏或 Agent。
