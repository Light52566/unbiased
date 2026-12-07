#!/usr/bin/env python3
"""Create the seed backlog from .github/roadmap/issues.yml.

Idempotent: an issue whose title already exists (open or closed) is skipped.
Needs `gh` logged in with repo access and PyYAML.

    python3 scripts/seed-issues.py [--repo owner/name] [--dry-run]
"""
import argparse, json, subprocess, sys
import yaml

ROADMAP = "https://claude.ai/artifact/JLTDJtziNWM5g8d9AKS3sM"
RESEARCH = "https://claude.ai/artifact/TyrBNnJz8gJVwm3fJjqL9v"


def gh(*args, data=None):
    out = subprocess.run(["gh", "api", *args], input=json.dumps(data) if data else None,
                         capture_output=True, text=True)
    if out.returncode:
        sys.exit(f"gh api {' '.join(args)} failed: {out.stderr}")
    return json.loads(out.stdout) if out.stdout.strip() else None


def paged(path):
    page, items = 1, []
    while True:
        batch = gh(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
        items += batch
        if len(batch) < 100:
            return items
        page += 1


def topo(items):
    by_key, done, order = {i["key"]: i for i in items}, set(), []
    def visit(i):
        if i["key"] in done:
            return
        done.add(i["key"])
        for d in i.get("deps", []):
            visit(by_key[d])
        order.append(i)
    for i in items:
        visit(i)
    return order


def body(i, numbers):
    lines = [f"### Context\n{i['context']}\n", "### Scope"]
    lines += [f"- {s}" for s in i["scope"]]
    lines += ["", "### Acceptance criteria"] + [f"- [ ] {a}" for a in i["ac"]]
    if i.get("out"):
        lines += ["", f"### Out of scope\n{i['out']}"]
    if i.get("deps"):
        lines += ["", "### Dependencies"] + [f"Depends on #{numbers[d]}" for d in i["deps"]]
    lines += ["", f"<sub>Plan: [roadmap]({ROADMAP}) · [bias research]({RESEARCH}) · seed key `{i['key']}`</sub>"]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="Light52566/unbiased")
    ap.add_argument("--file", default=".github/roadmap/issues.yml")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    items = yaml.safe_load(open(a.file))
    milestones = {m["title"].split()[0]: m["number"] for m in paged(f"repos/{a.repo}/milestones?state=all")}
    existing = {x["title"]: x["number"] for x in paged(f"repos/{a.repo}/issues?state=all") if "pull_request" not in x}
    numbers = {}
    for i in topo(items):
        if i["title"] in existing:
            numbers[i["key"]] = existing[i["title"]]
            print(f"skip   #{numbers[i['key']]} {i['title']}")
            continue
        payload = {"title": i["title"], "body": body(i, numbers), "labels": i["labels"],
                   "milestone": milestones[i["ms"]]}
        if a.dry_run:
            numbers[i["key"]] = 0
            print(f"would  {i['title']}")
            continue
        n = gh(f"repos/{a.repo}/issues", "--input", "-", data=payload)["number"]
        numbers[i["key"]] = n
        print(f"create #{n} {i['title']}")


if __name__ == "__main__":
    main()
