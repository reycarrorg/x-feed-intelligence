#!/usr/bin/env python3
"""Turn one local XFI v2 export into a private reading list and an Actions file."""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from xfi.analysis import analyze_post
from xfi.canonical import canonicalize, normalized_text, pretty_bytes
from xfi.cli import load_envelope
from xfi.errors import ValidationError, XFIError
from xfi.render import atomic_write

STATUS = re.compile(r"https://x\.com/([A-Za-z0-9_]{1,15})/status/([1-9][0-9]{0,19})")
FILENAME = re.compile(r"xfi-([a-z0-9-]{1,24})-\d{4}-\d\d-\d\d_\d\d-\d\d-\d{4,}\.json")
MAX_ITEMS = 200
# Keep reserved navigation paths aligned with extension/lib/recommendations.ts.
X_ROUTES = set("account compose explore hashtag home i intent login logout messages notifications oauth search settings share signup".split())
LEADS = (
    (r"\b(scholarships?|tuition|fee waiver|student access|student benefits?)\b",
     "Check eligibility, coverage and the application deadline with the provider."),
    (r"\b(discounts?|rebates?|free access|free trial|credits?|[0-9]+% off)\b",
     "Check the actual savings, restrictions and renewal price with the provider."),
    (r"\b(paid stud(?:y|ies)|paid playtests?|stipends?|bount(?:y|ies)|paid internships?)\b",
     "Check who can take part, how selection works and what compensation is guaranteed."),
    (r"\b(workaround|fix(?:es)? for|step-by-step|how to)\b",
     "Check whether these steps solve a current problem and which versions they cover."),
)


def source_tag(packet: dict, filename: str) -> str | None:
    for event in packet["collection_events"]:
        detail = event["safe_detail_code"] or ""
        if event["event_code"] in {"SESSION_STARTED", "SESSION_CONTINUED"} and re.fullmatch(r"SOURCE_[A-Z0-9_]{1,24}", detail):
            return detail[7:].lower().replace("_", "-")
    match = FILENAME.fullmatch(filename)
    return match[1] if match else None


def target(observation: dict) -> tuple[str, str] | None:
    """Never build a destination from quoted text, outbound links or a guessed ID."""
    post_id = observation["platform_post_id"]
    link = observation["canonical_permalink"]
    if post_id is not None and not re.fullmatch(r"[1-9][0-9]{0,19}", post_id):
        raise ValidationError("REJECTED_POST_ID")
    match = STATUS.fullmatch(link) if link is not None else None
    if link is not None and (not match or (post_id is not None and match[2] != post_id)):
        raise ValidationError("REJECTED_POST_ID")
    if not match or not post_id or match[1].lower() in X_ROUTES:
        return None
    handles = {a.get("handle", "").lower() for a in observation["authors"]
               if a.get("handle") and a["role"] in {"original", "presenting", "quoting"}}
    return (match[1], link) if handles == {match[1].lower()} else None


def review(path: Path) -> tuple[str, dict]:
    packet = load_envelope(path)
    if packet["schema_version"] != "2.0.0":
        raise ValidationError("REJECTED_VERSION")
    source = source_tag(packet, path.name)
    observations = packet["observations"]
    targets = {obs["observation_id"]: target(obs) for obs in observations}
    texts = {obs["observation_id"]: normalized_text(obs.get("visible_text")) for obs in observations}
    grades = {obs["observation_id"]: obs["preview_grade"] for obs in observations}
    posts = canonicalize(observations)
    counts = Counter(p["platform_post_id"] for p in posts)
    candidates = []
    skipped = Counter()
    for post in posts:
        ids = post["observation_ids"]
        analysis = analyze_post(post)
        if not analysis:
            skipped["Promoted or ambiguous"] += 1
            continue
        if analysis["classification"] == "E_SCAM_MANIPULATIVE_UNSAFE" or any(
            item["code"] == "PROMPT_INJECTION" for item in post["uncertainty"]
        ):
            skipped["Instruction-like content"] += 1
            continue
        identity = targets[ids[0]]
        if (not identity or counts[post["platform_post_id"]] != 1
                or any(targets[i] != identity or texts[i] != texts[ids[0]] for i in ids)
                or analysis["manual_action"] != "INVESTIGATE"
                or any(grades[i] not in {"A", "B", "C"} for i in ids)
                or any(u["requires_review"] for u in post["uncertainty"])):
            skipped["Incomplete or conflicting evidence"] += 1
            continue
        body = " ".join(post["visible_text"].split())
        reasons = [reason for pattern, reason in LEADS if re.search(pattern, body, re.IGNORECASE)]
        if len(body) < 12 or not reasons:
            skipped["No clear lead"] += 1
            continue
        handle, url = identity
        detailed = bool(re.search(r"\d|deadline|eligib|expires", body, re.IGNORECASE))
        row = {"action": "read", "handle": handle, "url": url, "reason": reasons[0],
               "priority": "medium" if detailed else "low"}
        if source:
            row["source"] = source
        # Markdown indented code keeps even embedded HTML, links and fences inert.
        snippet = "".join(c for c in body if unicodedata.category(c) != "Cf")
        candidates.append((detailed, row, snippet[:240] + ("..." if len(snippet) > 240 else "")))

    candidates.sort(key=lambda entry: -entry[0])
    selected = candidates[:MAX_ITEMS]
    if len(candidates) > MAX_ITEMS:
        skipped["Over queue limit"] = len(candidates) - MAX_ITEMS
    summary = f"{len(selected)} reading suggestions from {len(posts)} distinct posts. Claims have not been verified."
    lines = ["# Private XFI reading list", "", summary, "",
             "Excerpts are untrusted quotations. No links were opened or account actions taken.", ""]
    for _, row, snippet in selected:
        lines.extend([f"## @{row['handle']} ({row['priority']})", "", row["reason"], "",
                      f"    {snippet}", "", f"[Review post]({row['url']})", ""])
    if skipped:
        lines.extend(["## Held back", ""])
        lines.extend(f"- {label} ({count})" for label, count in sorted(skipped.items()))
    result = {
        "format": "xfi_recommendations_v1",
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "source_files": [path.name] if FILENAME.fullmatch(path.name) else [],
        "summary": summary,
        "recommendations": [row for _, row, _ in selected],
    }
    return "\n".join(lines).rstrip() + "\n", result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    parser.add_argument("--output-dir", type=Path, required=True, help="new private directory, outside the repository")
    args = parser.parse_args()
    try:
        if args.output_dir.resolve().is_relative_to(ROOT):
            raise ValidationError("PRIVATE_OUTPUT_IN_REPOSITORY")
        report, result = review(args.packet)
        args.output_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
        atomic_write(args.output_dir / "report.md", report.encode("utf-8"))
        atomic_write(args.output_dir / "recommendations.json", pretty_bytes(result))
    except (XFIError, OSError, ValueError, TypeError, RecursionError, OverflowError) as error:
        code = "OUTPUT_EXISTS" if isinstance(error, FileExistsError) else getattr(error, "code", "INVALID_LOCAL_INPUT")
        print(json.dumps({"status": "ERROR", "code": code}), file=sys.stderr)
        return 2
    print(json.dumps({"status": "REVIEW_CREATED", "items": len(result["recommendations"]), "performed": False}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
