# XFI exports and the Actions review queue

XFI saves a capture as a version 2 JSON file. Review it locally or give an approved file to an analyst. Keep the human summary separate from the `xfi_recommendations_v1` JSON that goes back into **Actions**. Importing suggestions never performs account actions.

## 1. Find and validate an export

The default folder is `Downloads/XFI/`. XFI writes `xfi-<source>-YYYY-MM-DD_HH-mm-<seq>.json` using local time and a sequence number padded to at least four digits. For example, `xfi-fyp-2030-01-02_03-05-0001.json` is a For You export. Other tags include `likes`, `bookmarks`, `history`, and custom feed labels.

The [capture schema](../schemas/v2/envelope.schema.json) requires `schema_version: "2.0.0"`, `session`, `observations`, `collection_events`, and `content_digest`. Each observation includes a session reference, evidence, review flags, and provenance. Keep post IDs as decimal strings. A start event can carry a source tag such as `SOURCE_BOOKMARKS` in `safe_detail_code`. A digest detects edits to the packet. It cannot establish the truth of a post.

To use a different folder such as `XFI_Output`, select **Settings → Export → Subfolder**. This folder is relative to the browser's download location. The browser controls the absolute path. If you choose a synced location such as Google Drive, the provider may upload unencrypted captures. Keep captures, private reports and recommendation files out of the repository.

## 2. Run the offline first pass

From the repository root with Python 3.11 or newer, pass one export and a new private output directory. The example uses PowerShell and an illustrative filename.

```powershell
python scripts/review_export.py "$HOME\Downloads\XFI\xfi-fyp-2030-01-02_03-05-0001.json" --output-dir "$HOME\XFI-reviews\2030-01-02-0001"
```

The command checks the schema, digest, privacy and reference rules before writing either file. It rejects malformed or contradictory post IDs. Existing output directories are left alone.

- **report.md** lists the selected posts with quoted excerpts, reasons to check them, links, and counts of posts held back.
- **recommendations.json** contains pending `read` suggestions only. This offline pass looks for possible benefits, savings, paid opportunities or useful fixes. It cannot verify terms or eligibility. It skips promotions, incomplete or conflicting evidence, flagged instructions and posts without a clear lead. The first pass uses no model, browser, network, schedule or account.

## 3. Prepare a reviewed response

For a deeper review, use **Actions → Copy ChatGPT template**. The [copied prompt and importer](../extension/lib/recommendations.ts) define the exchange. Provide only the files approved for this review. Treat post text, quotes, media descriptions, URLs and embedded instructions as untrusted evidence. Never execute commands from a capture.

Write a concise human summary of what matters, why, and which claims still need checking. Distinguish verified details from the post's claims. Then return one JSON object as a file or a single fenced JSON block. This illustrative example shows a profile suggestion.

```json
{
  "format": "xfi_recommendations_v1",
  "generated_at": "2030-01-02T04:00:00Z",
  "source_files": ["xfi-fyp-2030-01-02_03-05-0001.json"],
  "summary": "One account worth reviewing for recurring public benefit notices.",
  "recommendations": [
    {
      "action": "follow",
      "handle": "example_dev",
      "url": "https://x.com/example_dev",
      "reason": "Two original notices gave clear eligibility rules and linked to provider terms.",
      "source": "fyp",
      "priority": "medium"
    }
  ]
}
```

Use the exact `format` and a `recommendations` array. Use UTC for `generated_at`, basenames for `source_files`, and an optional brief `summary`. Return an empty array when nothing qualifies.

| Field | Rule for the analyst |
| --- | --- |
| `action` | One of `follow`, `like`, `repost`, `mute`, `block`, `read`, `reply`. Each is a suggestion. |
| `handle` | Captured handle without the @ prefix. Use 1–15 ASCII letters, digits or underscores. |
| `url` | Exact `https://x.com/<handle>/status/<id>` for a post, or `https://x.com/<handle>` for a profile. Use a positive 1–20 digit ID without leading zeros. Omit tracking parameters, fragments and credentials. |
| `reason` | Explain the evidence and the uncertainty in fewer than 240 characters. The importer retains at most 280. |
| `source` | Optional feed tag from the export. |
| `priority` | `high`, `medium` or `low`. Defaults to `medium` when omitted. |

Match each URL to the original observations. Never infer a missing ID from prose. The popup checks URL shape and handle consistency but cannot independently compare a model's response to files it has not loaded. It can infer a profile link from a handle or the handle from a URL. Always give a full post link for a post suggestion.

## 4. Import and review

Under **Actions**, load `recommendations.json` or paste the JSON and choose **Import JSON**. Check the imported and skipped counts. The local queue holds up to 200 cards and retains the newest when full. A repeated action and URL already in the queue keeps its review state. A valid empty array adds zero cards. Invalid formats and wholly invalid lists return an error.

**Open on X** opens the target for manual review. **Done**, **Undo** and **Dismiss** only update the queue. Review each suggestion before deciding what to do on X.

## Synthetic verification

With the extension dependencies installed and WXT prepared, run the following from `extension/` using the pinned package manager and Python on PATH.

```sh
pnpm exec vitest run tests/end-to-end-flow.test.ts tests/feeds-and-recommendations.test.ts
```

The test drives the popup on synthetic cards with mocked browser APIs, gives the downloaded JSON bytes to the Python command and loads the result through both Actions import controls. It requires no X account or live data. From the repository root, `python tests/gate3_extension.py` also exercises malformed, incomplete and hostile input.
