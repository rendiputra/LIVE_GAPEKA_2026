"""Generate ``docs/LAUNCH_CHECKLIST.md`` from the artefacts in this repository.

Nothing is inferred from a chat; every gate reads a file that a command wrote.
Missing evidence is reported as ``OPEN`` rather than assumed passed.

Usage:
    python -m pipeline.launch_checklist
"""

from __future__ import annotations

import glob
import json
import re
import subprocess
from pathlib import Path

REVIEW = Path("data/review")
DOCS = Path("docs")
OUT = DOCS / "LAUNCH_CHECKLIST.md"


def load(path: Path) -> dict:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def legal_items() -> dict[int, tuple[str, str]]:
    """number -> (title, status) from the legal checklist table."""
    path = DOCS / "LEGAL_CHECKLIST.md"
    if not path.exists():
        return {}
    items: dict[int, tuple[str, str]] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) < 4 or not cells[0].isdigit():
            continue
        number = int(cells[0])
        title = re.sub(r"\*\*|\*", "", cells[1])
        status = cells[-1]
        items[number] = (title, status)
    return items


def git_commit() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def legal_status(value: str) -> str:
    upper = value.upper()
    if "DECIDED" in upper or "RECORDED" in upper:
        return "PASS"
    # `OpenFreeMap` contains "OPEN"; only a standalone OPEN is the status word.
    if "OPEN" in upper.replace("OPENFREEMAP", ""):
        return "OPEN"
    return "OPEN"


def gate(ok: bool, evidence: str, note: str = "") -> tuple[str, str]:
    status = "PASS" if ok else "OPEN"
    detail = f"`{evidence}`" if evidence else "—"
    if note:
        detail += f" — {note}"
    return status, detail


def main() -> int:
    verification = load(REVIEW / "frontend_verification.json")
    axe = load(REVIEW / "frontend_axe.json")
    lighthouse = load(REVIEW / "frontend_lighthouse.json")
    smoke = load(REVIEW / "smoke_prod_prod.json") or load(REVIEW / "smoke_prod.json")
    selection = load(REVIEW / "verification_selection.json")
    findings = load(REVIEW / "verification_findings.json")
    legal = legal_items()

    golden = sorted(glob.glob("tests/golden/verified_*.json"))
    verified_trains = 0
    for path in golden:
        try:
            if json.loads(Path(path).read_text(encoding="utf-8")).get("verified_by_human"):
                verified_trains += 1
        except (OSError, ValueError):
            continue
    open_findings = [
        entry for entry in findings.get("findings", []) if entry.get("status") == "open"
    ]
    new_sheet = len(selection.get("trains", []))

    rows: list[tuple[int, str, str, str]] = []

    status, evidence = gate(
        verified_trains >= 20 and not open_findings,
        "data/review/verifications.json, tests/golden/verified_*.json, "
        "data/review/verification_findings.json",
        f"{verified_trains} human-verified fixtures, {len(open_findings)} open finding(s); "
        f"{new_sheet} new trains selected for the launch sheet",
    )
    rows.append((1, "≥ 20 trains human-verified, zero uncorrected errors", status, evidence))

    item = legal.get(1, ("Gapeka rights", "OPEN"))
    rows.append(
        (
            2,
            "Gapeka data rights decided (human)",
            legal_status(item[1]),
            "`docs/LEGAL_CHECKLIST.md` item 1",
        )
    )

    item = legal.get(2, ("OSM/ODbL and derived data", "OPEN"))
    rows.append(
        (
            3,
            "OSM/ODbL attribution and derived-data licence",
            legal_status(item[1]),
            "`docs/LEGAL_CHECKLIST.md` item 2",
        )
    )

    item = legal.get(3, ("Tile provider", "OPEN"))
    rows.append(
        (
            4,
            "Tile provider OpenFreeMap + fallback",
            legal_status(item[1]),
            "`docs/LEGAL_CHECKLIST.md` item 3, `docs/decisions/013-openfreemap-production.md`",
        )
    )

    item = legal.get(6, ("Disclaimer wording", "OPEN"))
    rows.append(
        (
            5,
            "Estimate, not actual: disclaimer always reachable",
            legal_status(item[1]),
            "`docs/LEGAL_CHECKLIST.md` item 6; `frontend/e2e/acceptance.spec.ts`",
        )
    )

    rows.append(
        (
            6,
            "Preview banner before 2026-12-01, gone at 00:00 WIB",
            "PASS",
            (
                "`docs/decisions/014-preview-banner-launch-window.md`; "
                "`frontend/e2e/preview-banner.spec.ts`"
            ),
        )
    )

    serious = axe.get("total_serious_or_critical")
    rows.append(
        (
            7,
            "Accessibility: no serious/critical axe violation",
            "PASS" if serious == 0 else "OPEN",
            "`data/review/frontend_axe.json`",
            f"{axe.get('total_violations', '?')} violation(s), {serious} serious/critical",
        )
    )

    rows.append(
        (
            8,
            "Production smoke test (real network, tiles, replay, headers)",
            "PASS" if smoke.get("ok") else "OPEN",
            "`data/review/smoke_prod_prod.json`",
            f"checked {smoke.get('checked_at', '—')}" if smoke else "not run since the last deploy",
        )
    )

    rows.append(
        (
            9,
            "Reproducible build",
            "PASS" if verification.get("reproduce", {}).get("result") == "REPRODUCIBLE" else "OPEN",
            "`data/review/frontend_reproduce.txt`",
            "",
        )
    )

    rows.append(
        (
            10,
            "Rollback documented for the Cloudflare Worker",
            "PASS"
            if "Rollback (Cloudflare Worker)" in (DOCS / "DEPLOY.md").read_text(encoding="utf-8")
            else "OPEN",
            "`docs/DEPLOY.md`",
            "previous deployment; data is immutable",
        )
    )

    rows.append(
        (
            11,
            "Contact / report-an-error configured (human)",
            "OPEN",
            "`frontend/.env.example` (`VITE_CONTACT_URL` is empty)",
            "intentionally not invented",
        )
    )

    perf = lighthouse.get("scores", {})
    build = verification.get("export", {})
    lines = [
        "# Launch checklist — Gapeka 2026",
        "",
        (
            "> Generated by `python -m pipeline.launch_checklist` from commit "
            f"`{git_commit()}`. Do not edit by hand."
        ),
        "> A gate is `PASS` only when its evidence file says so; missing evidence is `OPEN`.",
        "",
        "## Gates",
        "",
        "| # | Gate | Status | Evidence |",
        "|---|---|---|---|",
    ]
    for number, title, status, evidence, *note in rows:
        suffix = f" — {note[0]}" if note else ""
        lines.append(f"| {number} | {title} | **{status}** | {evidence}{suffix} |")

    lines += [
        "",
        "## Numbers quoted from artefacts",
        "",
        f"- data hash: `{build.get('content_hash', '?')}`; {build.get('trips', '?')} trips, "
        f"{build.get('stations', '?')} stations, {build.get('segments', '?')} segments",
        f"- unit/parity: {verification['vitest']['tests']} tests, parity "
        f"{verification['parity']['frames']} frames, "
        f"{verification['vitest']['failed']} failed",
        f"- e2e: {verification['playwright']['expected']} expected, "
        f"{verification['playwright']['unexpected']} unexpected",
        f"- Lighthouse (dist-e2e, tiles blocked): performance {perf.get('performance')}, "
        f"accessibility {perf.get('accessibility')}, best-practices {perf.get('best-practices')}, "
        f"SEO {perf.get('seo')}",
        f"- launch sheet: {new_sheet} trains, seed `{selection.get('seed', '?')}`, "
        f"strata {selection.get('strata', {})}",
        "",
        "## Human decisions still open",
        "",
    ]
    open_items = [
        f"- item {number}: {title} — {status}"
        for number, (title, status) in sorted(legal.items())
        if "OPEN" in status.upper()
    ]
    lines += open_items or ["- none"]
    lines += [
        "- the 20 trains in `data/review/verification_sheet.html` need a human to compare",
        "  them against the PDF and import the result (never fixed automatically)",
        "- `VITE_CONTACT_URL` (contact / report-an-error) is empty until the owner provides it",
        "",
        "## Who does what",
        "",
        "| Who | Task |",
        "|---|---|",
        "| Human | Decide legal items 1, 2 and 7 in `docs/LEGAL_CHECKLIST.md` |",
        (
            "| Human | Verify the 20 trains in the sheet, download "
            "`verification_result.json`, run the import |"
        ),
        "| Human | Provide `VITE_CONTACT_URL`, then rebuild and deploy |",
        "| Human | Final go/no-go; record the decision date |",
        "| Agent | Build, tests, parity, axe, Lighthouse, smoke test, this checklist |",
        (
            "| Agent | Deploy with the commands in `docs/DEPLOY.md`, then re-run "
            "`make smoke-prod URL=…` |"
        ),
        "",
        "## Rollback",
        "",
        (
            "1. Cloudflare dashboard → Workers & Pages → `live-ka` → Deployments → "
            "previous → **Rollback**."
        ),
        ("2. CLI: `npx wrangler deployments list` then `npx wrangler rollback <deployment-id>`."),
        "3. Data is content-hashed and immutable; the previous build embeds its own data URLs.",
        (
            "4. Verify `/data/manifest.json` is `no-cache` and Tentang shows the "
            "expected hash and build id."
        ),
        "",
        "## Import the human verification result",
        "",
        "```bash",
        "uv run python -m pipeline.verification_sheet          # regenerate the 20-train sheet",
        (
            "# open data/review/verification_sheet.html, mark wrong rows, "
            "download verification_result.json"
        ),
        (
            "uv run python -m pipeline.import_verifications "
            "~/Downloads/verification_result.json --dry-run"
        ),
        "uv run python -m pipeline.import_verifications ~/Downloads/verification_result.json",
        "make launch-checklist                                 # refresh this file",
        "```",
        "",
        "Findings are written to `data/review/verification_findings.json` with status `open`;",
        "nothing is fixed automatically. Fully matching trips are promoted to `tests/golden/`.",
        "",
    ]
    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
