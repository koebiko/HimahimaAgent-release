scoreboard players add #drop_seq blaze_seq 1
data modify entity @s Item.components."minecraft:custom_data" merge value {benchmark_registered:"yes",benchmark_drop_id:0,benchmark_drop_count:1,benchmark_drop_dimension:"minecraft:the_nether",benchmark_kill_count:0}
execute store result entity @s Item.components."minecraft:custom_data".benchmark_drop_id int 1 run scoreboard players get #drop_seq blaze_seq
execute store result entity @s Item.components."minecraft:custom_data".benchmark_drop_count int 1 run data get entity @s Item.count
data modify entity @s Item.components."minecraft:custom_data".benchmark_drop_uuid set from entity @s UUID
data modify entity @s Item.components."minecraft:custom_data".benchmark_drop_pos set from entity @s Pos
data modify entity @s Item.components."minecraft:custom_data".benchmark_player_pos set from entity __PLAYER__ Pos
execute store result entity @s Item.components."minecraft:custom_data".benchmark_kill_count int 1 run scoreboard players get __PLAYER__ blaze_kills
