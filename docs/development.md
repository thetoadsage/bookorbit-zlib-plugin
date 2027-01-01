# Development and maintenance

[← Back to README](../README.md)

The plugin is dependency-free. Its runtime is [`indexers/zlib/index.mjs`](../indexers/zlib/index.mjs); the root `index.mjs` is a compatibility symlink. Fixtures and validation scripts are not needed for installation.

## Validation

From the repository root, follow [AGENTS.md](../AGENTS.md) for the development and release workflow. Run all required checks before proposing a merge or release:

```sh
node verify.mjs
node --check indexers/zlib/index.mjs
node --check live-validate.mjs
node scripts/verify-update.mjs
git diff --check
```

[`live-validate.mjs`](../live-validate.mjs) is a developer-only probe that prints redacted response structure. It reads `BOOKORBIT_ZLIB_BASE_URL`, `BOOKORBIT_ZLIB_EMAIL`, and `BOOKORBIT_ZLIB_PASSWORD` from the environment. `--resolve-probe` checks file resolution without downloading the book. See [LIVE_SHAPE.md](../LIVE_SHAPE.md) for response-shape notes. Keep credentials, session values, personalized links, and raw responses out of logs and commits.

## Signing an update

Documentation-only changes need no version bump or new manifest. Runtime releases need a new version and signed manifest, followed by real BookOrbit updater validation before tagging.

Keep the private key outside this repository. Use the existing signing key and preserve the public key and update URLs unless a rotation or migration is explicitly authorized:

```sh
BOOKORBIT_PLUGIN_SIGNING_KEY=/secure/location/bookorbit-zlib-ed25519.pem \
BOOKORBIT_PLUGIN_PUBLIC_KEY=/secure/location/bookorbit-zlib-ed25519.pub.pem \
BOOKORBIT_PLUGIN_UPDATE_ROOT=https://raw.githubusercontent.com/thetoadsage/bookorbit-zlib-plugin/main \
node scripts/sign-update.mjs zlib
```

The optional public-key path checks that it matches the private key. The script embeds the update channel, signs the exact runtime bytes, and writes their checksum and signature to `updates/zlib.json`. Run all required checks afterward. Never move existing release tags or amend published release commits.

## Manual container installation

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
