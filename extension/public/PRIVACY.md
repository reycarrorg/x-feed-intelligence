# X Feed Intelligence privacy notice

Version 0.8.0 · Local consumer build

X Feed Intelligence (XFI) saves visible post cards from `https://x.com` to local JSON files only after you grant site access and press **Start capturing**. You can also try the built-in offline demo without signing into X or granting site access.

## What XFI reads

While you actively capture on `https://x.com`, XFI reads only top-level post cards currently visible in your browser viewport during normal browsing. This includes visible post text, public display names and handles, post IDs and links, displayed timestamps, quoted-post details, media metadata and alt text, outbound links, promotion indicators, and review flags (including flagging instruction-like text as inert plain data).

XFI uses foreground auto-scrolling on the visible tab after you press **Start capturing**. Under **Settings**, you can optionally enable:
- **Background capture & scrolling** while a tab is unfocused or hidden (honestly tagged as `collection_mode: "background_scroll"` with `document_visible: false` when hidden; browser power/memory savers may still throttle hidden tabs).
- **Continuous mode** to auto-save each batch (`50` to `1,500` posts) and keep rolling over without losing work or overlapping posts.
- **Duration timers** with optional automatic JSON export when the timer ends.
- **Refresh before starting a new capture** so each run starts from the top of the feed.
- **One-shot countdown and daily scheduled starts** using the browser's `alarms` permission (only runs while the browser is open and your PC is awake).

XFI never reads direct messages, passwords, cookies, authentication tokens, or other websites, calls X's private APIs, spoofs browser identity/human input, or performs account actions (likes, follows, reposts, replies, mutes, blocks, or clicks). The optional **Actions** tab only stores a local human-review queue (`xfi_recommendations_v1`) imported from JSON you paste or load; you open each `https://x.com/` link and confirm any action yourself. XFI still stops on login, verification, CAPTCHA, or rate-limit walls.

## What stays on your device

- **Extension local storage** keeps your preferences (export subfolder name, quick-feed handle and custom columns, continuous batch settings, on-page badge toggle, onboarding completion), your local **Actions** review queue (`xfi_recommendations_v1`), your export ledger (file sequence metadata, never post text), and a bounded recovery copy of your latest saved capture session so refreshes, tab switches, or browser restarts don't lose work.
- **Browser session storage** holds the active tab's live capture snapshot for fast reload recovery.
- **Exported JSON files** are saved through your browser's Downloads folder into your chosen subfolder (default: `XFI/`) as sequential timestamped files (`xfi-<source>-YYYY-MM-DD_HH-mm-<seq>.json`). XFI never deletes exported JSON files automatically.

XFI makes zero external network requests, runs no analytics or telemetry, and contains no remote code. Note that if your Downloads folder is synced by a cloud drive (such as OneDrive, Google Drive, or iCloud), that provider manages syncing under its own settings.

## Clearing and removing data

Use **Settings → Clear local data** to erase in-browser capture data and session history. Already-exported JSON files in your Downloads folder remain on your device until you delete or move them yourself. Uninstalling XFI removes its browser storage; it does not delete exported files. Use **Actions → Clear all** to clear imported recommendations.

Exported JSON files are human-readable and unencrypted.

## Project and reporting

Source and issue tracker: https://github.com/reycarrorg/x-feed-intelligence
Do not include private captures, cookies, or account credentials in public issue reports.
