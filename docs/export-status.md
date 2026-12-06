# Viewer source export status

Prepared: 2026-10-21, Europe/Paris.
Regenerated: 2026-11-15, after the page refactor and the hyphen rename.
Destination: the requested git folder.
This is a source preparation snapshot.
No repository has been initialized.

## Included

Viewer sources and required shared libraries.
Both coordination-pack dependencies are included.
WASM files remain pinned to web-ifc 0.0.77.
The page starts its features through js/webifc/viewer-boot.js.
Module files use hyphenated, lower-case names.
Existing navigation thumbnails are also included.
Application source files are byte-for-byte copies.

## Export adjustments

- Build script runs Vite only.
- Hub converter script is removed.
- Package metadata declares Apache-2.0.
- Lockfile root license metadata matches.
- Dependency versions remain unchanged.
- README describes current export limitations.
- Local configuration is excluded explicitly.
- An empty analytics configuration example exists.
- Full Apache-2.0 text is included.

## Remaining publication work

- Package runtime scripts into dist.
- Complete third-party licenses and notices.
- Resolve standalone navigation and Hub links.
- Reconcile fixed filenames and caching documentation.
- Supply the missing og-viewer.png social image.
- Decide root hosting versus GitHub Pages.
- Validate clean installation and browser behavior.
- Complete secret and dependency review.
- Prepare the tested deployment archive.

The social image is absent upstream.
Its current HTML URL remains unchanged.
Shared navigation still links other applications.
Hub pages themselves are not included.

## Inventory

See export-manifest.json for paths and SHA-256 hashes.
The manifest excludes its own checksum.
It distinguishes copies from generated or adjusted files.
