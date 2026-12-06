tag @s add benchmark_blaze_registered
execute if data entity @s Item.components."minecraft:custom_data"{benchmark_registered:"no"} run function benchmark:blaze/assign_drop
