"""Summarize the complete run; never substitute diagnostic coverage unions."""

import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

root = Path(__file__).resolve().parent
progress = (root / "unicode-network-validation.log").read_text()
assert progress.endswith("Node, Bun and Deno actual-WASM conformance: passed\n"), (
    progress
)


def counts(name):
    log = (root / name).read_text()
    results = [
        tuple(map(int, match))
        for match in re.findall(
            r"test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored;", log
        )
    ]
    assert results, name
    return dict(
        zip(
            ["passed", "failed", "ignored"],
            map(sum, zip(*results, strict=False)),
            strict=False,
        )
    )


def coverage(name):
    report = json.loads((root / name).read_text())["data"][0]
    result = {key: report["totals"][key] for key in ("lines", "branches", "functions")}
    component = [
        file
        for file in report["files"]
        if file["filename"].endswith("/sequences/right_sequence_walker.rs")
    ]
    assert len(component) == 1
    result["checked_walker"] = {
        key: component[0]["summary"][key] for key in ("lines", "branches", "functions")
    }
    if "wasm" in name:
        result["wrappers"] = {
            file["filename"]: {
                key: file["summary"][key] for key in ("lines", "branches", "functions")
            }
            for file in report["files"]
            if any(
                file["filename"].endswith("/rust/wasm/src/" + leaf)
                for leaf in ("engine.rs", "engine_log.rs", "lib.rs")
            )
        }
        assert len(result["wrappers"]) == 3
        for file in result["wrappers"].values():
            for metric in file.values():
                assert metric["count"] == metric["covered"], file
    return result


result = {
    "native": counts("unicode-network-native-full.log"),
    "wasm": counts("unicode-network-wasm-full.log"),
    "native_coverage": coverage("unicode-network-native-coverage.json"),
    "wasm_coverage": coverage("unicode-network-wasm-coverage.json"),
}
for mode in ("Debug", "Release"):
    log = (root / f"unicode-network-csharp-{mode}-full.log").read_text()
    match = re.search(
        r"Passed!\s+- Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+), Total:\s+(\d+)",
        log,
    )
    assert match, mode
    match_path = re.search(r"Attachments:\s*\n\s*([^\n]+coverage.cobertura.xml)", log)
    assert match_path, mode
    report = ET.parse(match_path[1].strip()).getroot()
    component = [
        entry
        for entry in report.findall(".//class")
        if entry.attrib["filename"].endswith("/CheckedUnicodeSequenceWalker.cs")
    ]
    assert component
    result["csharp_" + mode] = {
        **dict(
            zip(
                ["failed", "passed", "skipped", "total"],
                map(int, match.groups()),
                strict=False,
            )
        ),
        "coverage": {
            key: int(report.attrib[key])
            for key in (
                "lines-covered",
                "lines-valid",
                "branches-covered",
                "branches-valid",
            )
        },
        "checked_walker": [
            {key: entry.attrib[key] for key in ("line-rate", "branch-rate")}
            for entry in component
        ],
    }
for key, name in [("js", "js-full"), ("repository", "repository-tests")]:
    log = (root / ("unicode-network-" + name + ".log")).read_text()
    result[key] = {
        field: int(re.search(r"(?:#|ℹ) " + field + r" (\d+)\b", log)[1])
        for field in ("tests", "pass", "fail", "skipped")
    }
    assert result[key]["fail"] == 0
print(json.dumps(result, indent=2))
