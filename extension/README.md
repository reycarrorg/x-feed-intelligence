# X Feed Intelligence — Browser Extension (0.8.0 Consumer Polish)

Local-only, read-only browser extension for capturing visible X posts, saving ChatGPT-ready timestamped JSON exports, and reviewing recommendations in a fast queue.

## Three-tab everyday design

- **Capture:** Plain-language states (`Ready`, `Capturing`, `Paused`, `Export ready`, `Needs attention`), one primary action button, **Distinct posts / Repeat sightings / Posts per min** counters, visible **Auto-stop** duration + live countdown badge, live **Scroll speed** slider with presets (`Slow` / `Normal` / `Fast` / `Turbo`), and a **2×3 Quick feeds** grid (`For You`, `History`, `Likes`, `Bookmarks`, `AI`, `Education`) that switches feeds and labels exports automatically.
- **Actions:** Paste or load ChatGPT’s `xfi_recommendations_v1` JSON to review suggested `follow`, `like`, `repost`, `mute`, `block`, `read`, and `reply` items with **Open on X**, **Done**, and **Dismiss** tracking. Review queue only—XFI never performs automated account actions. Includes **Copy ChatGPT template**.
- **Settings:** Your `@handle` (for `Likes` & `History`, also auto-detected from visible navigation), editable custom feed columns, export subfolder, **Continuous mode** (auto-save every `50–1,500` posts & keep scrolling), optional background capture (`background_scroll`), refresh-before-start, duration timer + auto-export, countdown & daily scheduled starts (`alarms`), on-page badge toggle, offline demo, and confirmed **Clear local data**.

## Filenames & Google Drive output

Exports use local date and **hour/minute only**, source tag, and a sequence number:

`xfi-<source>-YYYY-MM-DD_HH-mm-<seq>.json` (e.g. `xfi-fyp-2026-12-19_02-05-0001.json`)

See [docs/CHATGPT_INTEGRATION.md](../docs/CHATGPT_INTEGRATION.md) for the full `xfi_recommendations_v1` template, ChatGPT prompt, and the offline command for turning a validated export into a report and a review queue.

If export confirmation is interrupted, select **Retry export**. XFI checks the browser's tracked download for the same saved capture and shows its original filename if it finished. An interrupted download can be saved again. **Clear local data** removes captures and their retry links. You can export a new capture while the browser finishes saving a previous file. JSON files in Downloads stay on disk until you remove them.

## Load in Chromium (Brave, Chrome, Edge)

1. Open `brave://extensions` (or `chrome://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `extension/.output/chrome-mv3`.

## Load in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `extension/.output/firefox-mv3/manifest.json`.
