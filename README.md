# Z-Library for BookOrbit

Search Z-Library by ISBN, title, and author, then download ebooks in **EPUB, AZW3, MOBI, or PDF** format.

[**Latest release**](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases/latest) · [Release history](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases)

Requires a Z-Library account. The plugin uses the unofficial EAPI, which may change. BookOrbit manages credentials and downloads; the plugin keeps sessions in memory and does not log credentials or resolved download links.

## Responsible use and disclaimer

**You are responsible for how you use this plugin.** Only access, download, or share material you have the legal right to use in that way. Follow applicable copyright laws and the terms of any services you use. A book appearing in search results does not give you permission to download or distribute it.

Z-Library and its mirrors are third-party services. This plugin does not verify the safety or legality of their content. Use the plugin at your own risk.

To the fullest extent permitted by law, the authors and contributors provide this plugin **as is, without warranty of any kind**, and disclaim liability for claims, losses, or damages arising from your use or misuse of the plugin or third-party services, including copyright claims, account restrictions, and data loss.

## Installation guide

[**Download index.mjs**](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases/latest/download/index.mjs) from the latest release. Skip the source code archives. The version shown in the screenshots may differ from yours.

### Install the plugin

1. In BookOrbit’s request settings, open **Sources**. Under **Plugins**, select **Install plugin** and upload `index.mjs`.
2. In **Install this plugin?**, check that the name is **Z-Library** and the type is `zlib`. Review the code and permissions, then select **Install plugin**.

<details>
<summary>Show screenshots for steps 1–2</summary>

![Step 1. Install plugin in the upper-right corner of Plugins](docs/setup/install.png)

![Step 2. Install plugin at the bottom of the confirmation dialog](docs/setup/confirm.png)

</details>

### Configure the indexer

In the **Add indexer** form for **Z-Library**, fill in the following fields.

3. Keep the default **Base URL** (`https://z-lib.sk`) or choose another [Z-Library mirror](#z-library-mirrors).
4. Enter your **Z-Library password** in **API key**. You don’t need a separate API key.
5. Under **Access**, leave **Provider (mock or eapi)** set to `eapi` for live searches.

<details>
<summary>Show screenshot for steps 3–5</summary>

The screenshot shows the previous default, `https://z-lib.gd`. New sources use `https://z-lib.sk`.

![Steps 3–5. Base URL and API key under Connection, then Provider under Access](docs/setup/connection.png)

</details>

6. Scroll down and enter your **Z-Library email**. Select at least one **Ebook format** and optionally add **Languages**.
7. Leave **Enabled** on and select **Save**.

<details>
<summary>Show screenshot for steps 6–7</summary>

![Steps 6–7. Z-Library email above the search options and Save at the bottom left](docs/setup/save.png)

</details>

Select **Test connection** on the saved source to verify login and check up to five results for *Pride and Prejudice* using your language and format settings. The test shows your remaining daily downloads when available. It never requests a download link. Browser installation and signed updates take effect without a restart.

### Z-Library mirrors

Choose a domain that supports EAPI over HTTPS. Enter only the base address in **Base URL**, without `/eapi` or a login path.

**Verify the domain before signing in.** The plugin sends your login details to that address. If you see a certificate warning, choose another verified domain.

**Main domains**

- `https://z-lib.sk` (default)
- `https://z-library.sk`
- `https://z-library.im`
- `https://z-lib.fm`

**Mirrors**

- `https://1lib.sk`
- `https://z-lib.gd`
- `https://z-lib.gl`
- `https://z-lib.by`
- `https://z-library.website`
- `https://zlib.bz`
- `https://z-library.qa`
- `https://z-library.ec`

Availability varies by region and can change over time. To switch domains, change **Base URL**, select **Save**, then run **Test connection**. Updating the plugin leaves your saved address unchanged.

Click a linked title to review the book before downloading. Titles are linked only when Z-Library supplies a valid book page on your configured mirror.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Provider | `eapi` | Use `mock` for offline testing. |
| Base URL | `https://z-lib.sk` | HTTPS address of the EAPI service. |
| Prefer ISBN matches | Off | Enable to skip the title and author search when ISBN finds usable results. Requires BookOrbit’s **Search by ISBN**. |
| Enhanced release titles | Off | Add publisher and year to release names when available. The download filename keeps the original book title. |
| Ebook formats | `epub,azw3,mobi,pdf` | Formats to search for; select at least one. |
| Languages | Empty | Language names or codes. Overrides the request's language when set. |

The **Languages** setting accepts names and ISO codes such as `Portuguese`, `pt`, `por`, `pt-BR`, or `zh-Hans`. Regional and script tags use the base language. Unrecognized filter values pass through to the provider; unrecognized result languages remain unstated.

## Choosing your search settings

For the widest selection of editions and formats, leave **Search by ISBN** on in BookOrbit and **Prefer ISBN matches** off in Z-Library.

| Search by ISBN (BookOrbit) | Prefer ISBN matches (Z-Library) | How Z-Library searches |
|---|---|---|
| On | Off | **Recommended.** Search by ISBN and by title and author at the same time. |
| On | On | Try ISBN first. Search by title and author only if the ISBN search returns no usable results. This can reduce API requests. |
| Off | Either | Search by title and author only. Try this if ISBN searches consistently return the wrong book. |

If the request has no ISBN, the plugin searches by title and author regardless of either setting. **Prefer ISBN matches** was previously called **ISBN-first search**. Your saved preference carries over.

## How search works

In combined mode, the plugin merges duplicates and includes candidates from both searches in a list of up to 50 results. BookOrbit scores and ranks the results. **Prefer ISBN matches** changes which searches run, without changing how BookOrbit ranks matches.

BookOrbit may still display **“searched the ISBN”** when the plugin searched both ways. That label describes the query passed to the plugin.

Combined mode starts up to two searches, one for ISBN and one for title and author. If one fails before BookOrbit's overall deadline, results from the other are retained with a generic log warning. A failure with no results remains an error.

BookOrbit can show cover thumbnails in the release picker. It requests images on demand from the supported Z-Library cover host without sending your login details. Missing covers do not prevent a grab.

File sizes are included when available. BookOrbit can request a download link during inspection and reuse it for an immediate grab.

### Connection errors

If login works but the sample search returns no books, **Test connection** reports that separately from a response with no usable records. A narrow language or format filter may exclude the sample. Try a normal search for a book in your selected language before changing settings. An ordinary search with no matches still returns an empty list.

Search and **Test connection** retry a failed search query once for HTTP 500, 502, 503 or 504 and temporary network errors such as connection resets. The plugin waits 350–650 ms and starts the retry only within the first eight seconds of the search. The plugin does not retry login or file resolution on network errors. BookOrbit may retry an automated grab after a timeout or connection failure.

The plugin skips retries on HTTP 429. A `Retry-After` header also prevents immediate retries on the server errors above and on HTTP 307. A valid delay in seconds or an HTTP date pauses new searches, connection tests and file resolution for that source and mirror in memory for up to one hour. HTTP 429 without a usable delay pauses requests for one minute.

An explicit download quota refusal pauses file resolution for five minutes while searches remain available. This local pause does not predict when Z-Library resets the allowance. **Test connection** shows the allowance reported by your account when available. The plugin sets no daily limit.

When either the ISBN or title and author query finds books, the plugin waits up to 1.5 seconds for the other query before returning the available results. BookOrbit's own deadline can end the search earlier. If one query fails and the other finds nothing, the plugin reports the failure.

If BookOrbit cannot reach Z-Library, check the mirror address and network connection. An authentication failure means the login was rejected or did not return a usable session.

### HTTP 307 during search or download

If the EAPI redirects a search or download-link request back to the exact same HTTPS URL and sets an eligible cookie, the plugin retries once. It preserves authentication and the original request body. The extra cookies apply only to that retry.

Thanks to [@atulrnt](https://github.com/atulrnt) for [fixing file resolution](https://github.com/thetoadsage/bookorbit-zlib-plugin/pull/17) when searches succeeded but downloads failed with HTTP 307.

## Updates and compatibility

Use **Check for updates** in BookOrbit's request settings. Automatic signed updates are optional. BookOrbit verifies the downloaded file's **SHA-256 checksum and Ed25519 signature** before installing it.

The plugin uses **BookOrbit plugin API v1**. BookOrbit fetches the [update manifest](updates/zlib.json) and plugin from this repository's `main` branch. If your installation lacks update metadata, reinstall the plugin once using the steps above to enable update checks.

See the [release notes](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases) for changes and tested BookOrbit versions.

<details>
<summary>Manual container installation</summary>

Place the runtime at `/data/plugins/indexers/zlib/index.mjs` inside the BookOrbit container. Set the host directory mounted at `/data` and the application container name, then run from this repository:

```sh
: "${BOOKORBIT_DATA_DIR:?Set the host directory mounted at /data}"
: "${BOOKORBIT_CONTAINER:?Set the BookOrbit application container name}"
mkdir -p "$BOOKORBIT_DATA_DIR/plugins/indexers/zlib"
if [ -f "$BOOKORBIT_DATA_DIR/plugins/indexers/zlib/index.mjs" ]; then
  cp -p "$BOOKORBIT_DATA_DIR/plugins/indexers/zlib/index.mjs" "$BOOKORBIT_DATA_DIR/plugins/indexers/zlib/index.mjs.bak"
fi
cp indexers/zlib/index.mjs "$BOOKORBIT_DATA_DIR/plugins/indexers/zlib/index.mjs"
docker restart "$BOOKORBIT_CONTAINER"
```

A manual copy does not validate BookOrbit's signed updater path.

</details>

## Development

The plugin is dependency-free. Its runtime is [`indexers/zlib/index.mjs`](indexers/zlib/index.mjs); the root `index.mjs` is a compatibility symlink. Fixtures and validation scripts are not needed for installation.

Follow [AGENTS.md](AGENTS.md) for the development and release workflow. Run all required checks before proposing a merge or release:

```sh
node verify.mjs
node --check indexers/zlib/index.mjs
node --check live-validate.mjs
node scripts/verify-update.mjs
git diff --check
```

[`live-validate.mjs`](live-validate.mjs) is a developer-only probe that prints redacted response structure. It reads `BOOKORBIT_ZLIB_BASE_URL`, `BOOKORBIT_ZLIB_EMAIL`, and `BOOKORBIT_ZLIB_PASSWORD` from the environment. `--resolve-probe` checks file resolution without downloading the book. See [LIVE_SHAPE.md](LIVE_SHAPE.md) for response-shape notes. Keep credentials, session values, personalized links, and raw responses out of logs and commits.

<details>
<summary>Signing an update</summary>

Documentation-only changes need no version bump or new manifest. Runtime releases need a new version and signed manifest, followed by real BookOrbit updater validation before tagging.

Keep the private key outside this repository. Use the existing signing key and preserve the public key and update URLs unless a rotation or migration is explicitly authorized:

```sh
BOOKORBIT_PLUGIN_SIGNING_KEY=/secure/location/bookorbit-zlib-ed25519.pem \
BOOKORBIT_PLUGIN_PUBLIC_KEY=/secure/location/bookorbit-zlib-ed25519.pub.pem \
BOOKORBIT_PLUGIN_UPDATE_ROOT=https://raw.githubusercontent.com/thetoadsage/bookorbit-zlib-plugin/main \
node scripts/sign-update.mjs zlib
```

The optional public-key path checks that it matches the private key. The script embeds the update channel, signs the exact runtime bytes, and writes their checksum and signature to `updates/zlib.json`. Run all required checks afterward. Never move existing release tags or amend published release commits.

</details>
