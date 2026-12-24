# Diagram sources

The two diagrams of the README, light and dark, in Excalidraw style. Everything here is generated from `gen.py`:

| File | Role |
|---|---|
| `gen.py` | the layout as code: **edit this one**, never the files below |
| `NAME.excalidraw`, `NAME-dark.excalidraw` | the scenes; they open on excalidraw.com |
| `render.py` | exports each scene to a self-contained SVG (font embedded, no external URL) and a PNG preview |
| `NAME.svg`, `NAME-dark.svg` | the exports shown by the README, stamped with the hash of their scene |

| Diagram | Shows | Follows |
|---|---|---|
| `functional` | the path of one request: who asks, the access check, the write boundary, the audit log | `plugins/gcp-core-node/src/projects/`, `helpers/shadowWrite.ts`, `service/` |
| `architecture` | the packages, the adopter kit, the CI and what they talk to | `plugins/*/package.json`, `plugins/gcp-core-node/src/service/`, `templates/`, `.github/workflows/` |

Update a diagram in the same pull request as the change it describes. No company, person, host or project id in a label.

## Regenerate

`render.py` needs headless Chrome or Chromium (`CHROME`) and a tools folder that is not committed
(`EXCALIDRAW_TOOLS`): `excalidraw.bundle.js`, the `exportToSvg` function of Excalidraw 0.18 bundled for the browser,
and `fonts/Excalifont/*.woff2`. Build it once, outside the repository:

```sh
tools=$HOME/.cache/excalidraw-tools && mkdir -p "$tools" && cd "$tools"
npm init -y >/dev/null
npm install --no-fund --no-audit --save-exact \
  @excalidraw/excalidraw@0.18.0 react@18.3.1 react-dom@18.3.1 esbuild@0.25.12
printf '%s\n' 'export { exportToSvg } from "@excalidraw/excalidraw";' >entry.js
npx esbuild entry.js --bundle --minify --format=iife --global-name=ExcalidrawLib \
  --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --define:import.meta.url='"http://localhost/"' --loader:.css=empty \
  --outfile=excalidraw.bundle.js
mkdir -p fonts && cp -R node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont fonts/
```

Then, from the root of the repository:

```sh
export EXCALIDRAW_TOOLS=$HOME/.cache/excalidraw-tools CHROME=<path to chrome>
python3 docs/diagrams/gen.py docs/diagrams
python3 docs/diagrams/render.py docs/diagrams functional functional-dark architecture architecture-dark
for d in functional functional-dark architecture architecture-dark; do
  python3 .harness/scripts/diagrams-render.py --stamp "$d"
done
python3 .harness/scripts/diagrams-render.py --check   # what the CI runs
rm docs/diagrams/*.png                                # previews: look at them, do not commit them
```
