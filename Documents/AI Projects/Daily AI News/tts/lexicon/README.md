# Pronunciation data

| File | What | Source / license |
|---|---|---|
| `lexicon.json` | Hand-written Tagalog stress/IPA entries (function words, numbers, news vocabulary). Wins over everything else. | ARQAgents (Mayumi), corrected after Wiktionary review (phase 2) |
| `wiktionary-tl.json` | ~22,000 Tagalog words with a single Standard-Tagalog phonemic IPA, normalised to Kokoro's symbols (plain vowels, ˈ stress, no word-initial/final glottal stop, ay/aw/oy as aɪ/aʊ/oɪ, monosyllables unstressed). Homographs with two readings (e.g. batas) are left out. | **Contains data from Wiktionary (CC BY-SA 4.0), via kaikki.org** (wiktextract, enwiktionary dump 2026-10-01). This derived file is **CC BY-SA 4.0**. https://kaikki.org/dictionary/Tagalog/ |
| `stems.json` | `{surface word: root}`, used only for words missing from the lexicon (root -> stress class). Precomputed offline; production does not run the stemmer. | Produced with **andrianllmm/tagalog-stemmer** (MIT, (c) 2025 Andrian Lloyd Maagma, https://github.com/andrianllmm/tagalog-stemmer) and its bundled `tgl_wordlist.txt` (MIT). ~75% accurate, hence lowest priority. |
| `companies.json`, `places-names.json`, `english-in-taglish.json` | Names, English-in-Taglish and acronym tables | ARQAgents |

Lookup order for a Tagalog-route word: hand lexicon -> Wiktionary -> (unknown word) stem map root stress -> affix/penult rules.
Regenerate: `voice-dataset/training/build_wikt_lexicon.py` (needs the kaikki JSONL, kept outside the repo) then `build_stem_map.py` (voice venv).
Wiktionary conflicts with the hand lexicon are logged outside the repo (`ARQ Voice Training/mayumi/sources/wikt_conflicts.json`); 37 hand entries were corrected after review (bigas, buwan, buwis, kanina, marami, salamin, tindahan, makita ...).
