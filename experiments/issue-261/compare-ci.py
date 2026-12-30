"""Compare each pinned template tree with link-cli, with content matches for CI files.

Run from the repository root after cloning the templates at the recorded SHAs
under experiments/issue-261/ci-logs/templates/{rust,js,csharp,python,java,cpp}.
"""

import re
import runpy
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
root = here.parents[1]
out = root / "dev/log/issues/261/pulls/263/templates"
previous = runpy.run_path(str(here.parent / "issue-207/compare-ci-files.py"))


def selected(path):
    if path.startswith(("dev/log/", "docs/case-studies/")):
        return False
    return (
        previous["ci_input"](path)
        or re.search(r"(^|/)(ci|scripts|workflows|hooks|buildSrc|cmake)/", path)
        or re.search(
            r"(^|/)(Dockerfile|Makefile|pom.xml|CMakeLists.txt|package.json|Cargo.toml|pyproject.toml|.*\.csproj|.*\.sh)$",
            path,
        )
        or re.search(
            r"(workflow|coverage|lint|release|audit|dependabot|pipeline)", path
        )
    )


def tree(folder, rev):
    listing = subprocess.check_output(
        ["git", "ls-tree", "-rz", rev], cwd=folder, text=True
    )
    for row in listing.rstrip("\0").split("\0"):
        meta, path = row.split("\t", 1)
        yield path, meta.split()[2]


def features(data):
    # Adjacent words retain command order despite YAML indentation or comments.
    words = re.findall(rb"[a-z0-9_./-]+", data.lower())
    return set(zip(words, words[1:], strict=False))


def similarity(left, right):
    return 2 * len(left & right) / max(1, len(left) + len(right))


def main():
    local = dict(tree(root, "51f4b828"))
    local_hashes = set(local.values())
    files = {}
    for path in local:
        if selected(path):
            data = subprocess.check_output(
                ["git", "show", f"51f4b828:{path}"], cwd=root
            )
            files[path] = features(data)
    with (out / "comparison.tsv").open("w") as report:
        print(
            "template\tpath\tbase comparison\tCI area\tnearest local CI content\tDice",
            file=report,
        )
        for line in (out / "revisions.txt").read_text().splitlines():
            name, sha, _ = line.split()
            folder = here / "ci-logs/templates" / name
            for path, digest in tree(folder, sha):
                status = "absent"
                if digest in local_hashes:
                    status = "identical content"
                elif path in local:
                    status = "different"
                fields = [name, path, status]
                if selected(path):
                    target = features((folder / path).read_bytes())
                    score, match = max(
                        (similarity(target, content), source)
                        for source, content in files.items()
                    )
                    fields += [
                        previous["purpose"](path),
                        match if score else "-",
                        f"{score:.3f}",
                    ]
                else:
                    fields.extend(["-", "-", "-"])
                print(*fields, sep="\t", file=report)
    with (out / "local-ci.tsv").open("w") as listing:
        for path in files:
            print(path, local[path], previous["purpose"](path), sep="\t", file=listing)


if __name__ == "__main__":
    main()
