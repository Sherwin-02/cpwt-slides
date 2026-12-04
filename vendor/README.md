# Vendored libraries

Kept in the repo so the app works offline. Unmodified copies of:

- `qrcode.js`: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 by Kazuhiko Arase, MIT licence (header in file)
- `jsQR.js`: [jsQR](https://github.com/cozmo/jsQR) 1.4.0, Apache License 2.0
- `pdf.min.mjs`, `pdf.worker.min.mjs`: [PDF.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist` 6.4.299, `build/`), Apache License 2.0. Used only when a PDF is added, to turn each page into a picture.
