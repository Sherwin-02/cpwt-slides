# CPWT Slides

A laptop slide presenter for the projector at Citipointe West Tamil church events. It is a sister app to [CPWT Cue Pad](https://github.com/Sherwin-02/cpwt-cue-pad), with the same Sunday poster theme and the same phone remote.

Live app: https://sherwin-02.github.io/cpwt-slides/

## Setup on the night

1. On the Mac, open the app in Chrome, with the projector plugged in by HDMI as a second screen (not mirrored).
2. Press **Projector**. Chrome may ask to manage windows on all your displays: allow it, and the projector window opens on the second screen. Click that window once to make it fill the screen, or better, press ⌃⌘F on it (View › Enter Full Screen), which stays full screen when you click the laptop screen. If page full screen drops, the window stretches over the projector screen by itself and the next click or key press on it fills the screen again.
   If the laptop screen goes grey or the projector leaves full screen whenever you click the laptop, check that System Settings › Desktop & Dock › **Displays have separate Spaces** is on (it needs a log out and back in).
3. To use a phone as a remote, press **Remote**, scan the code with the phone's camera, then hold the phone's code up to the laptop's camera. Both need to be on the same wifi.

Everything is stored on the laptop and works without internet once the page has been opened online once.

## Slides

- Drag pictures (JPG, PNG, Canva exports), PDFs or videos (MP4, MOV, WebM) onto the window, or press **+ Add**. Each PDF page becomes a slide.
- PowerPoint (.pptx) files can be added directly: each slide is redrawn as a picture. The look is approximate (fonts the Mac doesn't have, effects and animations differ; charts, SmartArt, tables and embedded videos are left out), so check each slide. For an exact copy, or for Keynote and old .ppt files, export as PDF first (File › Export › PDF) and add the PDF.
- Settings › **Set all to Fade / Set all to Cut** changes every slide in the show at once; **New slides start with** picks the transition for slides you add.
- Press **Edit** to rename, rearrange by dragging, add notes, choose Fade or Cut, set the Home picture, delete, and add or rename section headings.
- Editing never changes the projector. It only changes when you press GO, Show, Back, Home, Black or a hotkey. A live slide that you edit or delete stays on screen until you move on.

## Controls

| Action | Presenter | Keys | Phone |
| --- | --- | --- | --- |
| Next slide | GO | Space, Enter, →, ↓, Page Down | GO |
| Previous slide | Back | ←, ↑, Page Up | Back |
| Pick what GO shows next | click a slide | | |
| Show a slide now | Show (on hover) or double-click; with **Show on click** ticked, a single click | | tap it |
| Home slide | Home | H | Home |
| Black screen on/off | Black | B or . | Black |
| Video play/pause | ▶ / ❚❚ | P | ▶ / ❚❚ |

USB clickers and Bluetooth page-turner pedals send these keys, so they work too.

The Home slide shows at start-up, after the last slide and when you press Home. It uses the show's Home picture, or the CPWT logo on the poster background.

## Development

Plain ES modules with no build step, cached by a service worker for offline use. On every change, bump `VERSION` in `sw.js` and `APP_VERSION` in `js/app.js`, and add any new file to the cache list in `sw.js`.

- `index.html` + `js/app.js`: presenter window
- `projector.html` + `js/projector.js`: projector window (talks to the presenter over a `BroadcastChannel`, reads media from IndexedDB)
- `js/media.js`: turns files into slides (PDF pages via the vendored PDF.js)
- `js/pptx.js`: rough PowerPoint import (reads the .pptx zip and redraws each slide on a canvas)
- `js/pairing.js`, `js/remote-host.js`, `js/remote-client.js`: phone remote (from Cue Pad)
- `js/sections.js`, `js/ask.js`: sections and non-blocking dialogs (from Cue Pad)

Cue Pad is on the same origin (sherwin-02.github.io), so this app uses its own IndexedDB name, storage keys and cache names.

Tests: `NODE_PATH=$(npm root -g) node tests/smoke.mjs` (needs Playwright and ffmpeg). `tests/Church deck.pptx` is made by `tests/make_pptx.py` (python-pptx).
