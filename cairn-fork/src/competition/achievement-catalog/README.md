# Achievement catalog

The release catalog defines Minecraft achievement IDs, event predicates, and resource routes. Score and eligibility are unknown in the release data. The benchmark can still report observed advancements and milestone timings.

The release includes the vanilla advancement files and their checksums. Scoring metadata can be supplied locally as `rules-metadata.json`, which Git ignores. Users with permission to use the tournament rules and a local Minecraft 1.21.11 server JAR can regenerate the full catalog with `python cairn-fork/scripts/generate-achievement-catalog.py`. Its expected inputs are `docs/rules/RULES.md` and `local-test/server/versions/1.21.11/server-1.21.11.jar`. Run it in a private working copy because it also regenerates tracked catalog files.

Use `listAchievements()` and `getAchievement(id)` for the achievement model. Use `getRuleMetadata(id)` and `getRawAdvancement(id)` for locally supplied scoring and raw game data.
