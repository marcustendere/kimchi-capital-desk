# kimchi-capital-desk
Public research data feed: Korean exchange notices, crypto news RSS and public Telegram previews, scored by a deterministic ontology. Research only, not financial advice.

## Always-on desk (Kimchi Capital v3.4)

`.github/workflows/desk.yml` runs every 30 minutes (and on demand) and publishes to the orphan `data` branch:

- `deep_read.json`: the Deep Read file the app loads by default: https://raw.githubusercontent.com/marcustendere/kimchi-capital-desk/data/deep_read.json
- `deep_state.json`: rolling first-seen state for exchange flags and deposit/withdrawal halts
- `status.json`: time and run id of the last build

`src/onto33.js` is the same deterministic ontology the app runs; `research/deep_read.js` reads the feeds;
`research/event_study.json` is the Upbit notice event study shown alongside verdicts. No keys are stored here. An optional
repository secret `TYPESAFE_API_KEY` turns on Jev post screening; without it the lexicon stance is used.

Research only. No trading. Not financial advice. GitHub may delay or skip scheduled runs under load; the app labels the file's age.
