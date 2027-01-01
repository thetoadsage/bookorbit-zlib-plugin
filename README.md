# Z-Library for BookOrbit

Search Z-Library by ISBN, title, and author, then download ebooks in **EPUB, AZW3, MOBI, or PDF** format.

[**Latest release**](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases/latest) · [Release history](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases)

[Install](#installation-guide) · [Mirrors](#z-library-mirrors) · [Settings](#settings) · [Troubleshooting](#troubleshooting) · [Updates](#updates-and-compatibility)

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

Select **Test connection** to verify your login and sample search. It shows your remaining daily downloads when available and never requests a download link. No restart is needed for browser installation.

## Z-Library mirrors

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

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Provider | `eapi` | Use `mock` for offline testing. |
| Base URL | `https://z-lib.sk` | HTTPS address of the EAPI service. |
| Prefer ISBN matches | Off | Enable to skip the title and author search when ISBN finds usable results. Requires BookOrbit’s **Search by ISBN**. |
| Enhanced release titles | Off | Add publisher and year to release names when available. The download filename keeps the original book title. |
| Ebook formats | `epub,azw3,mobi,pdf` | Formats to search for; select at least one. |
| Languages | Empty | Language names or codes. Overrides the request's language when set. |

**Languages** accepts names and codes such as `Portuguese`, `pt`, `por`, `pt-BR`, or `zh-Hans`. See [language handling](docs/behavior.md#language-handling) for details.

### Search preferences

For the widest selection of editions and formats, leave **Search by ISBN** on in BookOrbit and **Prefer ISBN matches** off in Z-Library.

| Search by ISBN (BookOrbit) | Prefer ISBN matches (Z-Library) | How Z-Library searches |
|---|---|---|
| On | Off | **Recommended.** Search by ISBN and by title and author at the same time. |
| On | On | Try ISBN first. Search by title and author only if the ISBN search returns no usable results. This can reduce API requests. |
| Off | Either | Search by title and author only. Try this if ISBN searches consistently return the wrong book. |

Without an ISBN, the plugin searches by title and author. Existing **ISBN-first search** preferences carry over.

[How searches, covers, and release results work](docs/behavior.md#search-results).

## Updates and compatibility

Use **Check for updates** in BookOrbit's request settings. Automatic signed updates are optional and do not require a restart. BookOrbit verifies the downloaded file's **SHA-256 checksum and Ed25519 signature** before installing it.

The plugin uses **BookOrbit plugin API v1**. BookOrbit fetches the [update manifest](updates/zlib.json) and plugin from this repository's `main` branch. If your installation lacks update metadata, reinstall the plugin once using the steps above to enable update checks.

See the [release notes](https://github.com/thetoadsage/bookorbit-zlib-plugin/releases) for changes and tested BookOrbit versions. For advanced installations, see [manual container installation](docs/development.md#manual-container-installation).

## Troubleshooting

| Symptom | What to know or check |
| --- | --- |
| Login or connection fails | Check your account details and HTTPS base address. Verify the domain before signing in; do not ignore certificate warnings. |
| Login succeeds but the sample search finds no books | The sample search may not match your language or format filters. A normal search can return no matches without an error. |
| Search or download temporarily fails (HTTP 307, 429, or 5xx) | Service issues can affect availability. Wait for any stated retry delay; repeated requests may make rate limiting worse. |
| Download quota reached | Daily limits come from your Z-Library account, not the plugin. An explicit quota refusal temporarily pauses file resolution for five minutes; this is not the quota reset time. |
| Updates unavailable | Check whether the installed plugin includes update metadata; see [Updates and compatibility](#updates-and-compatibility). |

For details on partial results, retries, redirects, and quota handling, see [Search and download behavior](docs/behavior.md).

When reporting an issue, include your BookOrbit and plugin versions, the step that failed, and the redacted error message. Do not include credentials, session values, or personalized download links. See [open issues](https://github.com/thetoadsage/bookorbit-zlib-plugin/issues).

## Development and contributing

The plugin is dependency-free. See [Development and maintenance](docs/development.md) for manual container installation, validation, and release signing. For security disclosures, see [SECURITY.md](SECURITY.md).
