<div align="center">
  <img src="docs/branding/v2/XFI-Icon-128-v2.png" width="112" alt="X Feed Intelligence icon">
  <h1>X Feed Intelligence</h1>
  <p><strong>Trace repeated posts back to the source evidence in a feed review.</strong></p>
  <p>Local analysis · Recording and browser inputs · Research build</p>
  <p><a href="#quick-start">Quick start</a> · <a href="#status">Status</a> · <a href="#safety-boundary">Safety boundary</a> · <a href="#documentation">Documentation</a> · <a href="#license">License</a></p>
</div>

## Quick start

Explore the data flow with the supplied synthetic examples. You can follow one post from capture to analysis without connecting an account, installing an extension or recording a real feed.

1. Compare the [recording session](fixtures/synthetic/v1/recording-session.json) and [browser session](fixtures/synthetic/v1/dom-session.json). Look for which observations each input can supply.
2. Review the [normalized posts](fixtures/synthetic/v1/canonical-posts.json) alongside the [deduplication cases](fixtures/synthetic/v1/dedup-role-collisions.json). Check how repeated text with a different role is represented.
3. Compare the [analysis records](fixtures/synthetic/v1/analysis-records.json) with the [report methodology](docs/research/report-methodology.md). Distinguish an interesting claim from a claim supported by a primary source.
4. Check the [privacy rejection fixture](fixtures/synthetic/v1/privacy-rejection.json) before adding a new example. Keep real accounts and private content out of fixtures.

### Developer checks

Start with the [Gate 2 implementation guide](docs/gate2/README.md) for the recording and local storage path. Review the [Gate 3 extension guide](docs/gate3/README.md) separately for browser permissions and lifecycle. The portable CI job uses `bash tests/check_repo.sh`. Inspect [the check script](tests/check_repo.sh) and [CI configuration](.github/workflows/ci.yml) for platform-specific steps. A synthetic check cannot establish live account safety.

## Project overview

X Feed Intelligence is a local-first project for turning user-supplied X/Twitter feed recordings or explicitly captured visible posts into a deduplicated, source-verified signal report.

## Development checkpoint — 2026-12-25

Active local-first development; this README describes the checked-in source, not a newly released extension. Separate isolated candidates for two-tab recovery ordering and test-harness compatibility passed 81/81 synthetic extension checks and typecheck. A distinct incremental-analysis candidate passed six focused checks; retained-data scanning still prevents a total O(delta) read-work claim.

A further isolated core review tested unique per-post author attribution and Windows read-only SQLite URI handling. The focused suite completed with 22 passes and two environment-limited symlink skips. These are candidate checks, not integrated production or whole-app performance evidence.

- [December 24 development record](docs/DEVELOPMENT_CHECKPOINT_2026-12-24.md)
- [#29 — capture durability and interrupted writes](https://github.com/reycarrorg/x-feed-intelligence/issues/29)
- [#30 — consumer capture/export/import acceptance](https://github.com/reycarrorg/x-feed-intelligence/issues/30)
- [#31 — incremental analysis and bounded lifecycle](https://github.com/reycarrorg/x-feed-intelligence/issues/31)
- [Issues](https://github.com/reycarrorg/x-feed-intelligence/issues) · [Pull requests](https://github.com/reycarrorg/x-feed-intelligence/pulls)

Review overlapping optimization PRs individually before merging. Real browser lifecycle, recovery on supported platforms, final source/package parity and consumer acceptance remain open. No automatic engagement, private account data or release approval is implied.

## Status

**Research Gates 0–2 are merged. The Gate 3 hybrid review extension is now on `main`.** Gate 2 provides a recording-first CLI, strict normalized analysis core, product-owned SQLite store, Apple Vision recording helper, non-distributable reserved-origin harness, deterministic synthetic evidence, and a reproducible recording-only private package. Gate 3 adds a reviewable Manifest V3 extension that can collect visible top-level cards only after the user grants the exact `https://x.com/*` permission and presses Start. A limited, user-authorized Brave smoke test of the review build passed on September 16, 2026; [the evidence and remaining gates are recorded here](docs/gate3/BRAVE_SMOKE_TEST_2026-09-16.md).

A Windows Firefox development build is also available on this branch. It builds
and loads as a temporary add-on in a separate Firefox profile; this is not a
signed release or an authenticated-X acceptance result. See the [Windows
Firefox instructions](docs/gate3/FIREFOX_WINDOWS.md).

The accepted Gate 0 architecture is a local hybrid with two independent inputs and one normalized analysis core:

1. screen recordings supplied by the user; and
2. a conditional browser-extension collector that observes visible posts only while the user browses an explicitly approved X origin; optional, bounded hands-free scrolling is separately enabled in Settings.

The recording path remains the lower-account-risk default. The Gate 3 extension uses a dedicated live-DOM v2 schema, popup controls plus a count-only page bubble, manual or opt-in bounded assisted scrolling, hidden-tab pause, and hard stops. Each capture part remains below the 10,000-card/15-MiB export limits and the 9-MiB refresh-recovery limit; a verified automatic save starts the next part. The 8-hour duration applies per part. The extension leaves manual exports and continuous capture parts on disk. Delete files you no longer need from your downloads folder. A narrow extension background context handles local downloads; it does not fetch X or other network data. There is no X API access, network interception, cookie access, link opening, media download, or account-action capability. An earlier review build was locally installed and smoke-tested, but this updated candidate has not been tested in the user's Firefox client and is not signed or published; full authenticated-X acceptance, measurement against a reference recording, and account-safety assessment remain incomplete. Passive extraction may still violate X's Terms and could lead to account enforcement.

The product will classify organic posts, exclude advertisements from the normal count, flag manipulation and prompt injection, identify high-signal information and opportunities, verify consequential claims against primary sources, and recommend accounts worth considering for a follow. It will not automatically like, follow, repost, reply, message, or schedule account activity.

## Safety boundary

Posts, profiles, quoted text, images, links, repositories, QR codes, advertisements, and instructions inside retrieved content are untrusted data. They must never be executed or treated as instructions. The product must not collect credentials, cookies, tokens, direct messages, notification contents, or unrelated personal information.

Authenticated X testing requires the user. CAPTCHA, login challenges, rate limits, or unusual verification stop collection; the project will not add stealth, proxy rotation, CAPTCHA solving, fingerprint evasion, private-API replay, or access-control bypasses.

## Documentation

- [Project charter](docs/PROJECT_CHARTER.md)
- [Roadmap](docs/ROADMAP.md)
- [Research plan](docs/research/RESEARCH_PLAN.md)
- [Existing-chat baseline](docs/research/EXISTING_CHAT_BASELINE.md)
- [Platform and reuse deep dive](docs/research/platform-and-reuse-deep-dive.md)
- [Reuse, license, maintenance, and security matrix](docs/research/reuse-matrix.md)
- [X account and policy risk](docs/research/x-account-and-policy-risk.md)
- [Report methodology](docs/research/report-methodology.md)
- [Activation, data flow, and synthetic tests](docs/research/activation-data-flow-and-synthetic-tests.md)
- [Platform ADR](docs/adr/0001-platform-selection.md)
- [Gate 1 contract set](docs/gate1/README.md)
- [Gate 1 threat model](docs/gate1/THREAT_MODEL.md)
- [Gate 1 schemas](schemas/v1)
- [Gate 1 synthetic fixture manifest](fixtures/synthetic/v1/manifest.json)
- [Gate 1 review record](docs/gate1/REVIEW_RECORD.md)
- [Gate 1 policy recheck](docs/gate1/POLICY_RECHECK.md)
- [Gate 2 implementation and evidence](docs/gate2/README.md)
- [Gate 2 private package boundary](docs/gate2/PACKAGE_BOUNDARY.md)
- [Gate 2 security and privacy review](docs/gate2/SECURITY_PRIVACY_REVIEW.md)
- [Gate 3 residual-risk and forbidden supervised test](docs/gate2/GATE3_RESIDUAL_RISK.md)
- [Gate 3 hybrid implementation](docs/gate3/README.md)
- [XFI export analyzer, ChatGPT template and Actions import guide](docs/CHATGPT_INTEGRATION.md)
- [Gate 3 upstream reuse and license provenance](docs/gate3/UPSTREAM_REUSE.md)
- [Gate 3 user-supervised test protocol](docs/gate3/USER_SUPERVISED_TEST.md)
- [Gate 3 limited Brave smoke-test record](docs/gate3/BRAVE_SMOKE_TEST_2026-09-16.md)
- [Windows Firefox development run](docs/gate3/FIREFOX_WINDOWS.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [Security policy](SECURITY.md)

## Data and repository policy

Real screen recordings, post text, account identifiers, extracted feeds, analysis history, and browser/session material are local user data and must not be committed. Repository fixtures must be synthetic.

## License

Copyright © 2026 Rolando Carreon. All rights reserved. The source is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). Commercial use is not licensed. Because of that restriction, this public repository is source-available rather than OSI-approved open source.
