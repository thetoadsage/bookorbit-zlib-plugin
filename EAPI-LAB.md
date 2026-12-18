# Live EAPI lab

Run with Node 22 or newer from the repository root. Use a trusted HTTPS origin
in BOOKORBIT_ZLIB_BASE_URL. Supply BOOKORBIT_ZLIB_EMAIL and BOOKORBIT_ZLIB_PASSWORD
through your secret manager or environment. Credentials go to the selected origin.
Never paste credentials into commands or issue reports.

```sh
node scripts/eapi-lab.mjs --live
node scripts/eapi-lab.mjs --live --deep --json > live-response-lab.json
```

Choose one command per run. The second saves detailed measurements to a gitignored
file. Rename it with a date before repeating if you want to compare snapshots.
Without --live the tool uses fixtures and ignores credentials. Run the lab tests with
`node --test scripts/eapi-lab.test.mjs`.

## What a run measures

A normal run usually makes nine requests. One login supports four plugin searches
and four control requests. Searches use Pride and Prejudice, the same title with
English selected, ISBN 9780141439518, and a nonsense query. Each asks for five EPUBs.
The control builds the expected form independently and reuses the session headers.
It shares the network, account, mirror and authentication code. Agreement cannot
isolate account restrictions or prove a provider outage.

Deep mode adds up to seven requests using the same session. It omits the source
header once, removes the format filter, requests PDF, requests page two, checks
profile availability and inspects detail and formats for the first release.
No file resolution, download, import, settings changes or persistent monitoring.
The plugin may retry requests. Requests are sequential with a two-second pause.
HTTP 429 or Retry-After stops further network calls. Respect provider cooldowns.

## Reading the JSON

Each row includes plugin request events followed by the control when available.
The first row also carries the deep probes. Timings in milliseconds exclude pacing.
Events include HTTP status, time to headers, body completion and inspection time,
decoded body bytes, retry hints and response shape. Profiles and logins omit
field names. Search field counts distinguish missing, null and empty values.
The report excludes body values such as book titles, IDs, links and credentials.
Review schema names before sharing reports.

- raw counts API books, accepted counts plugin releases, control counts direct results.
- matches checks the encoded form and source header. sharedWithTitle counts distinct
  IDs shared with the first search, without persisting identifiers.
- coverage counts nonempty normalized metadata. issues estimates common rejection
  reasons under the EPUB filter, so outsideEpub is expected for exploratory PDF probes.
- both-empty flags a positive query returning no books in either path. all-filtered
  means the API returned records but the plugin kept none. inconsistent flags a
  zero versus nonzero disagreement. Check individual counts for smaller differences.
- An unexpected hit can indicate fuzzy search. A single sample cannot prove a regression.

Exit 0 means the core smoke checks passed and requested deep probes returned success.
Exit 1 flags an anomaly or incomplete run. Exit 2 indicates a setup or execution error.
