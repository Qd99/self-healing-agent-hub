# Pinned Markdown parser

`marked-18.4.0.js` is the unmodified `lib/marked.esm.js` distribution from `marked@18.4.0` (MIT). Its license is in `marked-LICENSE.txt`.

- Source: https://www.npmjs.com/package/marked/v/18.4.0
- npm tarball integrity: `sha512-evbvoaiBPFO2lk2kSkIbrwjPMuX/HjKyefPdZbtwccsJWY91xlLF/SzB5hRsAOwStztmKC09i+IGsUcTYMt//A==`
- JavaScript SHA-256: `bf0068ef0cdeb934b4326fb2aa4fa76ef590537d967b24b9a9dd3bac38420371`
- License SHA-256: `8e3a3f82f59a60958f56ca08f445647c32a4733dc7ca6c2c46f6eb898471ab9c`

The first-party `workbench-markdown.js` consumes tokens and emits an escaped tag allowlist. It does not use Marked's arbitrary HTML output. No runtime CDN or extra npm install is needed. Tests bind the exact third-party bytes; do not format or manually patch the distribution. Upgrades replace the pinned file and its checksum after reviewing upstream provenance and rerunning document/XSS and browser tests.
