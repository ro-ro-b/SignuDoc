# Third-Party Notices

SignuDoc includes bundled third-party assets that remain under their own
licenses. The project license applies to SignuDoc's code, but it does not
replace the licenses for redistributed third-party files.

## Bundled third-party assets

### 1. Great Vibes font

- **Bundled path:** `src/assets/fonts/GreatVibes-Regular.ttf`
- **Used by:** `src/lib/services/pdf-fonts.ts` (typed signatures)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-GreatVibes-OFL.txt`

### 2. Noto Sans fonts

- **Bundled paths:** `src/assets/fonts/NotoSans-Regular.ttf`, `src/assets/fonts/NotoSans-Bold.ttf`
- **Source project:** https://github.com/notofonts/latin-greek-cyrillic (version 2.015, unhinted)
- **Used by:** `src/lib/services/pdf-fonts.ts` (text on signed PDFs and audit certificates)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-NotoSans-OFL.txt`

### 3. Noto Sans CJK JP font (modified)

- **Bundled path:** `src/assets/fonts/NotoSansCJKjp-Regular.ttf`
- **Source project:** https://github.com/notofonts/noto-cjk (`Sans/Variable/TTF/NotoSansCJKjp-VF.ttf`)
- **Used by:** `src/lib/services/pdf-fonts.ts` (Chinese, Japanese and Korean text)
- **License:** SIL Open Font License 1.1
- **Full license text:** `src/assets/fonts/LICENSE-NotoSansCJK-OFL.txt`
- **Notes:** This is a modified version: fixed at weight 400, with only the default glyph of each character kept. The license file records how it was made.

### 4. Mozilla PDF.js legacy worker asset

- **Bundled path:** `public/pdfjs/5.5.207/legacy/build/pdf.worker.min.mjs`
- **Source project:** Mozilla PDF.js
- **License:** Apache License 2.0
- **Full license text:** `LICENSES/Apache-2.0.txt`

### 5. PDF.js standard fonts - PDFium-derived Foxit font files

- **Bundled path:** `public/pdfjs/5.5.207/standard_fonts/Foxit*.pfb`
- **Source project:** Mozilla PDF.js standard font assets
- **License text already bundled at:** `public/pdfjs/5.5.207/standard_fonts/LICENSE_FOXIT`
- **Notes:** The bundled notice identifies these files under the PDFium Authors copyright and license terms distributed with PDF.js.

### 6. PDF.js standard fonts - Liberation Sans

- **Bundled path:** `public/pdfjs/5.5.207/standard_fonts/LiberationSans-*.ttf`
- **Source project:** Mozilla PDF.js standard font assets
- **License:** SIL Open Font License 1.1
- **License text already bundled at:** `public/pdfjs/5.5.207/standard_fonts/LICENSE_LIBERATION`

### 7. ML-DSA-65 verifier bundle

- **Bundled file:** [`public/verify/pqc/ml-dsa-65.mjs`](public/verify/pqc/ml-dsa-65.mjs), used by Issuance receipt and PDF seal verification. Its header contains the complete MIT license notices for the four Noble packages in the build.
- **JavaScript included:** `@noble/post-quantum` 0.7.1, `@noble/hashes` 2.4.0 and `@noble/curves` 2.4.0 (MIT). The build also preserves the MIT notice for `@noble/ciphers` 2.4.0, a locked build dependency whose MIT notice is retained in the generated file.
- **Build inputs:** [`scripts/pqc/package-lock.json`](scripts/pqc/package-lock.json) pins the packages and the `esbuild` 0.27.0 build tool. [`scripts/pqc/build.mjs`](scripts/pqc/build.mjs) generates the JavaScript and copies the notices. The separate lockfile is the inventory for this build. [Release SBOM scope](SECURITY.md#verifying-a-release)

### Additional bundled assets

The PDF.js viewer and worker in `public/pdfjs/5.5.207/legacy/build/` include the [Apache 2.0 license](LICENSES/Apache-2.0.txt) and the [core-js notice](LICENSES/core-js-3.48.0-MIT.txt). The application includes [shadcn styles](LICENSES/shadcn-4.1.0-MIT.txt), [SK ID Solutions test certificates](LICENSES/SK-ID-Solutions-MIT.txt) and the [Plus Jakarta Sans font](public/verify/tenant/Plus-Jakarta-Sans-OFL.txt).

## Notes

- Include this file and the referenced license texts in release archives and other redistributions of the repository contents.
- If additional third-party assets are vendored into the repository later, add them here alongside their license texts.
