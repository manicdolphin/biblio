# Biblio

E-book reader for Android — EPUB and PDF — built like TagForge, Archive Player and Archive Editor (a WebView app with a small Kotlin host).

- **Library**: scans your book folders; covers, authors, series, progress; continue-reading shelf; group by author, series or folder; search and filters.
- **EPUB**: true pages (CSS columns) or continuous scroll; two-page spread on wide screens; themes (Day, Paper, Sepia, Dark grey, Night, Amber, Custom colours); fonts, size, line spacing, margins, justification, hyphenation; contents, bookmarks, footnote pop-ups, search with highlights.
- **PDF**: Android's PdfRenderer; single pages, spreads or scroll; pinch and double-tap zoom; theme tinting; search and read-aloud on Android 15+.
- **Dictionary**: long-press a word → Define (Free Dictionary API / Wiktionary), or send it to any dictionary/translate app.
- **Read aloud**: the phone's text-to-speech voices; sentence and word highlighting, follows the pages, speed/pitch/voice, sleep timer.

Desktop testing: `node tools/dev-server.js <books folder>` (needs poppler-utils for PDFs).
