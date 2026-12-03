# Traceable Review fixtures

All four PDFs contain original synthetic material and are distributed under the repository's MIT license. They are three pages each. The examples and measurements are fictional.

Run `python runtime/tests/fixtures/review/generate-fixtures.py` with ReportLab and Pillow installed. The generator uses ReportLab's invariant mode, built-in fonts for the Latin text, and Pillow's built-in font for the raster pages. Regeneration is byte-for-byte deterministic with the same library versions.

- `en-single-column.pdf` has print labels starting at 1187, curly quotes, an en dash, and a word hyphenated across lines.
- `en-two-column.pdf` draws left and right text in interleaved row order. A sentence continues from the bottom of the left column to the top of the right.
- `zh-cid.pdf` uses the non-embedded STSong-Light CID font with the predefined UniGB-UCS2-H CMap.
- `scanned-image-only.pdf` embeds a raster image per page.

`gold.json` records five manually annotated quotes per text PDF and the expected scan status. The paragraph numbers follow the extraction layout, with a new paragraph at a column boundary. The cross-column quote is located by its first paragraph.
