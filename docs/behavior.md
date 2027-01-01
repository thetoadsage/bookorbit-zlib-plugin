# Search and download behavior

[← Back to README](../README.md)

Reference for how the Z-Library plugin handles searches, connection failures, and download limits. For setup and common problems, see the [README](../README.md#troubleshooting).

## Search results

In combined mode, the plugin merges duplicates and includes candidates from both searches in a list of up to 50 results. BookOrbit scores and ranks the results. **Prefer ISBN matches** changes which searches run, without changing how BookOrbit ranks matches.

BookOrbit may still display **“searched the ISBN”** when the plugin searched both ways. That label describes the query passed to the plugin.

Combined mode starts up to two searches, one for ISBN and one for title and author. When either query finds books, the plugin waits up to 1.5 seconds for the other query before returning available results. BookOrbit's overall deadline can end the search earlier. If one query fails and the other finds books, those results are retained with a generic log warning. If one query fails and the other finds nothing, the plugin reports the failure.

BookOrbit can show cover thumbnails in the release picker. It requests images on demand from the supported Z-Library cover host without sending your login details. Missing covers do not prevent a grab.

Titles link to the book page when the provider supplies a valid page on the configured mirror. Review that page before downloading. File sizes are included when available. BookOrbit can request a download link during inspection and reuse it for an immediate grab.

## Language handling

The Languages setting accepts names and ISO codes. Regional and script tags use the base language. Unrecognized filter values pass through to the provider; unrecognized result languages remain unstated.

## Timeouts, partial results, and connection errors

**Test connection** checks up to five results for *Pride and Prejudice* with your selected language and format settings. If login works but the sample search returns no books, **Test connection** reports that separately from a response with no usable records. A narrow language or format filter may exclude the sample. Try a normal search for a book in your selected language before changing settings. An ordinary search with no matches still returns an empty list.

Search and **Test connection** retry a failed search query once for HTTP 500, 502, 503 or 504 and temporary network errors such as connection resets. The plugin waits 350–650 ms and starts the retry only within the first eight seconds of the search. The plugin does not retry login or file resolution on network errors. BookOrbit may retry an automated grab after a timeout or connection failure.

## Rate limits and download quotas

The plugin skips retries on HTTP 429. A `Retry-After` header also prevents immediate retries on the server errors above and on HTTP 307. A valid delay in seconds or an HTTP date pauses new searches, connection tests and file resolution for that source and mirror in memory for up to one hour. HTTP 429 without a usable delay pauses requests for one minute.

An explicit download quota refusal pauses file resolution for five minutes while searches remain available. This local pause does not predict when Z-Library resets the allowance. **Test connection** shows the allowance reported by your account when available. The plugin sets no daily limit.

## HTTP 307 during search or download

If the EAPI redirects a search or download-link request back to the exact same HTTPS URL and sets an eligible cookie, the plugin retries once. It preserves authentication and the original request body. The extra cookies apply only to that retry.

Thanks to [@atulrnt](https://github.com/atulrnt) for [fixing file resolution](https://github.com/thetoadsage/bookorbit-zlib-plugin/pull/17) when searches succeeded but downloads failed with HTTP 307.
