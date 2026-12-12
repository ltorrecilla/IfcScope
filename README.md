# liteAECO IFC Viewer and Audit

Browser-based IFC viewing, auditing, and coordination.
This source export excludes Project Hub.

**Status: source preparation; not release-ready.**
See [export status](docs/export-status.md) before deployment.

## Features

- IFC viewing and tablet controls.
- Quality audits and attribute editing.
- Excel-backed external attributes.
- Coordination, clashes, and relationships.
- BCF issues and coordination-pack reading.
- IFC subset and geometry exports.

## Development

Use Node.js 22.12+ or another supported runtime.
The locked Vite requirement is `^20.19.0 || >=22.12.0`.

```sh
npm ci
npm run dev
```

Open http://localhost:5173/tools/ifc-viewer-audit.html.

## Build status

`npm run build` builds the viewer only.
Static deployment packaging remains unfinished.
The generated `dist/` currently omits required scripts.
Do not deploy it by itself.

Tailwind and Tabulator use CDNs.
The fragments worker loads from unpkg.
Offline operation is not currently supported.
Optional analytics stays off without configuration.

## License

Copyright 2026 Luis Torrecilla (liteAECO).
Project code uses [Apache-2.0](LICENSE).
Third-party components retain their own licenses.
Their notice inventory still needs completion.
