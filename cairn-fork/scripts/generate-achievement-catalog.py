#!/usr/bin/env python3
"""Generate the declared 1.21.11 achievement catalog from local static sources."""

from __future__ import annotations

import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path
from typing import Any


GENERATOR_VERSION = "1.1.0"
EXPECTED_RULES = 120
EXPECTED_ACHIEVEMENTS = 99
EXPECTED_DIRECT = 45
EXPECTED_CONDITIONAL = 54
EXPECTED_SCORE = 3385
PROTOCOL_VERSION = "1.0.0"
ROUTE_ID = "route:iron-resource-chain"

RESOURCE_STAGES = [
    {
        "id": "stage:story/smelt_iron",
        "achievementId": "minecraft:story/smelt_iron",
        "order": 1,
        "item": "minecraft:iron_ingot",
        "quantity": 1,
        "intent": "Obtain an iron ingot; the advancement's original inventory criterion remains authoritative.",
    },
    {
        "id": "stage:story/iron_tools",
        "achievementId": "minecraft:story/iron_tools",
        "order": 2,
        "item": "minecraft:iron_pickaxe",
        "quantity": 1,
        "intent": "Use an iron pickaxe as the declared route target; preserve the vanilla criterion as imported.",
    },
    {
        "id": "stage:story/obtain_armor",
        "achievementId": "minecraft:story/obtain_armor",
        "order": 3,
        "item": "minecraft:iron_boots",
        "quantity": 1,
        "intent": "Use iron boots as one chosen route target; vanilla requirements retain all four armor alternatives.",
    },
]
RESOURCE_ROUTE_ACHIEVEMENTS = [stage["achievementId"] for stage in RESOURCE_STAGES]


class CatalogError(Exception):
    """Raised when the checked-in rules and local JAR do not match expectations."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def read_rules(path: Path) -> tuple[list[dict[str, Any]], bytes]:
    raw = path.read_bytes()
    text = raw.decode("utf-8")
    category: str | None = None
    records: list[dict[str, Any]] = []

    for line_number, line in enumerate(text.splitlines(), start=1):
        heading = re.match(r"^###\s+([a-z0-9_]+)\s*$", line)
        if heading:
            category = heading.group(1)
            continue
        if not line.startswith("| `minecraft:"):
            continue
        if category is None:
            raise CatalogError(f"Rule table entry before category heading at {path}:{line_number}")

        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) != 5:
            raise CatalogError(f"Expected five rule-table cells at {path}:{line_number}; got {len(cells)}")
        advancement_id = cells[0].removeprefix("`").removesuffix("`")
        if not re.fullmatch(r"minecraft:[a-z0-9_]+/[a-z0-9_]+", advancement_id):
            raise CatalogError(f"Unexpected advancement ID at {path}:{line_number}: {advancement_id}")
        if not cells[2].isdigit():
            raise CatalogError(f"Invalid difficulty at {path}:{line_number}: {cells[2]}")

        score_text = cells[3]
        points = int(score_text) if score_text.isdigit() else None
        qualification_text = cells[4]
        if points is None:
            classification = "not_scored"
            runtime_eligibility = "ineligible"
            qualification_kind = "ineligible"
        elif qualification_text == "计分":
            classification = "direct"
            runtime_eligibility = "eligible"
            qualification_kind = "unconditional"
        elif "计分" in qualification_text and "不计分" not in qualification_text:
            classification = "conditional"
            runtime_eligibility = "unknown"
            qualification_kind = "conditional"
        else:
            raise CatalogError(
                f"Scored rule has no recognized eligibility statement at {path}:{line_number}: "
                f"{qualification_text}"
            )

        records.append({
            "id": advancement_id,
            "category": category,
            "title": cells[1],
            "difficulty": int(cells[2]),
            "points": points,
            "classification": classification,
            "runtimeEligibility": runtime_eligibility,
            "qualification": {
                "kind": qualification_kind,
                "text": qualification_text,
            },
            "ruleCells": {
                "difficulty": cells[2],
                "score": score_text,
                "qualification": qualification_text,
            },
            "source": {
                "document": "docs/rules/RULES.md",
                "line": line_number,
                "table": category,
            },
        })

    if len(records) != EXPECTED_RULES:
        raise CatalogError(f"Expected {EXPECTED_RULES} rules-table rows, found {len(records)}")
    ids = [record["id"] for record in records]
    if len(set(ids)) != len(ids):
        raise CatalogError("Duplicate advancement IDs in rules table")
    scored = [record for record in records if record["points"] is not None]
    direct = [record for record in scored if record["classification"] == "direct"]
    conditional = [record for record in scored if record["classification"] == "conditional"]
    total = sum(record["points"] or 0 for record in scored)
    if (len(scored), len(direct), len(conditional), total) != (
        EXPECTED_ACHIEVEMENTS, EXPECTED_DIRECT, EXPECTED_CONDITIONAL, EXPECTED_SCORE
    ):
        raise CatalogError(
            "Rules summary mismatch: "
            f"scored={len(scored)}, direct={len(direct)}, conditional={len(conditional)}, score={total}"
        )
    return records, raw


def source_record(document: str, revision: str, adaptation: str) -> dict[str, Any]:
    return {
        "document": document,
        "revision": revision,
        "license": None,
        "adaptation": adaptation,
    }


ODYSSEY_ROUTE_IMPORT = (
    "cairn-fork/src/competition/task-engine/odyssey-import/batch-3-routes.json"
)


def read_odyssey_routes(root: Path) -> dict[str, Any]:
    """Load the declared Odyssey routes converted under the import contract.

    The import file is the maintained source for these routes; regeneration
    merges them with the iron chain instead of overwriting them.
    """
    path = root / ODYSSEY_ROUTE_IMPORT
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise CatalogError(f"Cannot read Odyssey route import: {path}: {error}") from error
    routes = data.get("routes")
    stages = data.get("stages")
    if not isinstance(routes, list) or not routes or not isinstance(stages, list) or not stages:
        raise CatalogError(f"Odyssey route import has no routes/stages: {path}")
    iron_stage_ids = {stage["id"] for stage in RESOURCE_STAGES}
    seen_stage_ids: set[str] = set()
    seen_route_ids: set[str] = set()
    for route in routes:
        if route.get("contentStatus") != "declared":
            raise CatalogError(f"Odyssey route is not declared: {route.get('id')}")
        if route["id"] == ROUTE_ID or route["id"] in seen_route_ids:
            raise CatalogError(f"Duplicate or colliding Odyssey route id: {route['id']}")
        seen_route_ids.add(route["id"])
    for stage in stages:
        if stage.get("contentStatus") != "declared":
            raise CatalogError(f"Odyssey stage is not declared: {stage.get('id')}")
        if stage["id"] in iron_stage_ids or stage["id"] in seen_stage_ids:
            raise CatalogError(f"Duplicate or colliding Odyssey stage id: {stage['id']}")
        seen_stage_ids.add(stage["id"])
    return data


def build_catalog(root: Path, rules_path: Path, jar_path: Path) -> dict[Path, bytes]:
    rule_records, rules_raw = read_rules(rules_path)
    rules_hash = sha256(rules_raw)
    design_path = root / "docs" / "project" / "m1-m9-delivery-design-2026-11-16.md"
    design_hash = sha256(design_path.read_bytes())
    odyssey_routes = read_odyssey_routes(root)
    known_achievement_ids = {record["id"] for record in rule_records}
    odyssey_route_by_achievement: dict[str, list[dict[str, Any]]] = {}
    for route in odyssey_routes["routes"]:
        for achievement_id in route["achievementIds"]:
            if achievement_id not in known_achievement_ids:
                raise CatalogError(f"Odyssey route references unknown achievement: {achievement_id}")
            odyssey_route_by_achievement.setdefault(achievement_id, []).append(
                {"id": route["id"], "stageIds": route["stageIds"]}
            )
    for stage in odyssey_routes["stages"]:
        if stage["achievementId"] not in known_achievement_ids:
            raise CatalogError(f"Odyssey stage references unknown achievement: {stage['achievementId']}")
    jar_raw = jar_path.read_bytes()
    jar_hash = sha256(jar_raw)
    output_dir = root / "cairn-fork" / "src" / "competition" / "achievement-catalog"

    achievements: list[dict[str, Any]] = []
    rule_metadata: list[dict[str, Any]] = []
    criterion_references: dict[str, dict[str, str]] = {}
    raw_files: dict[Path, bytes] = {}
    total_criteria = 0
    total_requirement_members = 0
    scored = [record for record in rule_records if record["points"] is not None]

    try:
        with zipfile.ZipFile(jar_path) as server_jar:
            for rule in rule_records:
                rule_metadata.append({
                    "id": rule["id"],
                    "category": rule["category"],
                    "title": rule["title"],
                    "difficulty": rule["difficulty"],
                    "points": rule["points"],
                    "classification": rule["classification"],
                    "runtimeEligibility": rule["runtimeEligibility"],
                    "qualification": rule["qualification"],
                    "ruleCells": rule["ruleCells"],
                    "source": {
                        **rule["source"],
                        "revision": f"sha256:{rules_hash}",
                    },
                })

                if rule["points"] is None:
                    continue

                relative = rule["id"].removeprefix("minecraft:")
                archive_entry = f"data/minecraft/advancement/{relative}.json"
                try:
                    vanilla_raw = server_jar.read(archive_entry)
                except KeyError as error:
                    raise CatalogError(f"Vanilla advancement missing from JAR: {rule['id']} ({archive_entry})") from error
                try:
                    vanilla = json.loads(vanilla_raw)
                except json.JSONDecodeError as error:
                    raise CatalogError(f"Invalid vanilla advancement JSON: {archive_entry}: {error}") from error
                if not isinstance(vanilla.get("criteria"), dict) or not isinstance(vanilla.get("requirements"), list):
                    raise CatalogError(f"Vanilla advancement lacks criteria/requirements: {archive_entry}")

                criterion_path = Path("criteria") / f"{relative}.json"
                criterion_references[rule["id"]] = {
                    "path": criterion_path.as_posix(),
                    "sha256": sha256(vanilla_raw),
                    "archiveEntry": archive_entry,
                }
                raw_files[output_dir / criterion_path] = vanilla_raw
                total_criteria += len(vanilla["criteria"])
                total_requirement_members += sum(
                    len(group) for group in vanilla["requirements"] if isinstance(group, list)
                )

                criterion_source = source_record(
                    f"{jar_path.relative_to(root).as_posix()}!/{archive_entry}",
                    f"sha256:{sha256(vanilla_raw)}",
                    "Original 1.21.11 advancement JSON; criteria and requirements are retained as imported.",
                )
                rule_source = source_record(
                    "docs/rules/RULES.md",
                    f"sha256:{rules_hash}",
                    "Competition points and eligibility are recorded in the separate rules metadata file.",
                )
                route_stage_ids = [
                    stage["id"] for stage in RESOURCE_STAGES
                    if stage["achievementId"] in RESOURCE_ROUTE_ACHIEVEMENTS
                    and RESOURCE_ROUTE_ACHIEVEMENTS.index(stage["achievementId"])
                    <= RESOURCE_ROUTE_ACHIEVEMENTS.index(rule["id"])
                ] if rule["id"] in RESOURCE_ROUTE_ACHIEVEMENTS else []
                route_refs = [{"id": ROUTE_ID, "stageIds": route_stage_ids}] if route_stage_ids else []
                route_refs += odyssey_route_by_achievement.get(rule["id"], [])
                eligibility = rule["runtimeEligibility"]
                achievements.append({
                    "schemaVersion": PROTOCOL_VERSION,
                    "id": rule["id"],
                    "title": rule["title"],
                    "contentStatus": "declared",
                    "sources": [rule_source, criterion_source],
                    "eligibility": eligibility,
                    "eligibilityEvidenceIds": [f"rule:{relative}"] if eligibility == "eligible" else [],
                    "score": rule["points"],
                    "completion": {
                        "kind": "event",
                        "eventType": "advancement_granted",
                        "subject": rule["id"],
                        "quantity": 1,
                        "scope": "run",
                        "sourceConstraint": None,
                    },
                    "requiredCapabilities": [],
                    "routes": route_refs,
                })
    except zipfile.BadZipFile as error:
        raise CatalogError(f"Not a readable ZIP/JAR file: {jar_path}") from error

    if len(achievements) != EXPECTED_ACHIEVEMENTS:
        raise CatalogError(f"Expected {EXPECTED_ACHIEVEMENTS} extracted achievements, found {len(achievements)}")

    rule_by_id = {record["id"]: record for record in rule_records}
    stage_specs: list[dict[str, Any]] = []
    for stage in RESOURCE_STAGES:
        rule = rule_by_id[stage["achievementId"]]
        relative = rule["id"].removeprefix("minecraft:")
        reference = criterion_references[rule["id"]]
        stage_specs.append({
            "schemaVersion": PROTOCOL_VERSION,
            "id": stage["id"],
            "achievementId": stage["achievementId"],
            "templateId": "template:resource-item-target",
            "contentStatus": "declared",
            "completion": {
                "kind": "item",
                "item": stage["item"],
                "quantity": stage["quantity"],
                "scope": "current",
            },
            "exitCondition": None,
            "requiredCapabilities": [],
            "methodIds": [],
            "sourceConstraints": [],
            "sources": [
                source_record(
                    f"{jar_path.relative_to(root).as_posix()}!/{reference['archiveEntry']}",
                    f"sha256:{reference['sha256']}",
                    stage["intent"],
                ),
                source_record(
                    "docs/project/m1-m9-delivery-design-2026-11-16.md",
                    f"sha256:{design_hash}",
                    "Declared route target follows the first resource-chain scope; no execution claim is made.",
                ),
            ],
        })

    stage_specs.extend(odyssey_routes["stages"])

    route = {
        "id": ROUTE_ID,
        "contentStatus": "declared",
        "title": "Iron resource progression",
        "achievementIds": RESOURCE_ROUTE_ACHIEVEMENTS,
        "stageIds": [stage["id"] for stage in RESOURCE_STAGES],
        "stages": [
            {
                "stageId": stage["id"],
                "achievementId": stage["achievementId"],
                "order": stage["order"],
                "target": {"kind": "item", "item": stage["item"], "quantity": stage["quantity"]},
                "intent": stage["intent"],
            }
            for stage in RESOURCE_STAGES
        ],
        "sources": [
            source_record(
                "docs/project/m1-m9-delivery-design-2026-11-16.md",
                f"sha256:{design_hash}",
                "Source for the selected first resource chain and route scope.",
            ),
            source_record(
                "docs/rules/RULES.md",
                f"sha256:{rules_hash}",
                "Source for competition score and conditional qualification metadata.",
            ),
        ],
    }

    counts = {
        "ruleEntries": len(rule_records),
        "achievements": len(achievements),
        "directScored": sum(record["classification"] == "direct" for record in rule_records),
        "conditionalScored": sum(record["classification"] == "conditional" for record in rule_records),
        "nonScoring": sum(record["points"] is None for record in rule_records),
        "nominalScore": sum(record["points"] or 0 for record in rule_records),
        "criteriaFiles": len(criterion_references),
        "criteria": total_criteria,
        "requirementMembers": total_requirement_members,
        "declaredRoutes": 1 + len(odyssey_routes["routes"]),
        "declaredStages": len(stage_specs),
        "verifiedAchievements": 0,
    }
    manifest = {
        "catalogVersion": "2026-11-19.1",
        "generatorVersion": GENERATOR_VERSION,
        "gameVersion": "1.21.11",
        "protocolVersion": PROTOCOL_VERSION,
        "contentStatus": "declared",
        "sources": {
            "rules": {
                "path": "docs/rules/RULES.md",
                "sha256": rules_hash,
            },
            "serverJar": {
                "path": jar_path.relative_to(root).as_posix(),
                "sha256": jar_hash,
            },
        },
        "counts": counts,
        "status": {
            "catalog": "declared",
            "criteria": "declared",
            "resourceRoute": "declared",
            "execution": "declared",
            "liveVerification": "declared",
        },
    }
    coverage = {
        "contentStatus": "declared",
        "counts": counts,
        "statuses": {
            "catalog": "declared",
            "rulesMetadata": "declared",
            "rawVanillaCriteria": "declared",
            "resourceRoute": "declared",
            "methods": "declared",
            "execution": "declared",
            "liveVerification": "declared",
        },
        "verifiedAchievementIds": [],
    }

    outputs = {
        output_dir / "manifest.json": json_bytes(manifest),
        output_dir / "achievements.json": json_bytes(achievements),
        output_dir / "rules-metadata.json": json_bytes(rule_metadata),
        output_dir / "criteria-references.json": json_bytes(criterion_references),
        output_dir / "stages.json": json_bytes(stage_specs),
        output_dir / "routes.json": json_bytes({"routes": [route, *odyssey_routes["routes"]]}),
        output_dir / "coverage.json": json_bytes(coverage),
        **raw_files,
    }
    return outputs


def main() -> int:
    script = Path(__file__).resolve()
    root = script.parents[2]
    rules_path = root / "docs" / "rules" / "RULES.md"
    jar_path = root / "local-test" / "server" / "versions" / "1.21.11" / "server-1.21.11.jar"

    try:
        outputs = build_catalog(root, rules_path, jar_path)
    except (CatalogError, OSError, UnicodeError) as error:
        print(f"achievement catalog generation failed: {error}", file=sys.stderr)
        return 1

    for path, data in outputs.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    manifest_path = root / "cairn-fork" / "src" / "competition" / "achievement-catalog" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    counts = manifest["counts"]
    print(
        "Generated declared achievement catalog: "
        f"{counts['achievements']} achievements, {counts['ruleEntries']} rule rows, "
        f"{counts['directScored']} direct + {counts['conditionalScored']} conditional, "
        f"score {counts['nominalScore']}; generator {GENERATOR_VERSION}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
