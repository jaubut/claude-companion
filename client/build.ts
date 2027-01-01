import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = import.meta.dir
const distDir = join(root, "dist")
const assetsDir = join(distDir, "assets")

rmSync(distDir, { recursive: true, force: true })
mkdirSync(assetsDir, { recursive: true })

const built = await Bun.build({
  entrypoints: [join(root, "src/main.tsx")],
  outdir: assetsDir,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "none",
  naming: {
    entry: "app.[ext]",
    chunk: "[name]-[hash].[ext]",
    asset: "[name].[ext]",
  },
  define: {
    "process.env.NODE_ENV": '"production"',
  },
})

if (!built.success) {
  for (const log of built.logs) console.error(log)
  process.exit(1)
}

const cssOutputs = built.outputs.filter((o) => o.path.endsWith(".css"))
const cssLinks = cssOutputs
  .map((o) => {
    const name = o.path.split("/").pop()!
    return `  <link rel="stylesheet" href="./assets/${name}">`
  })
  .join("\n")

const html = `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Companion — A2UI v2 (OpenAI Intelligent UI)</title>
${cssLinks}
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./assets/app.js"></script>
</body>
</html>
`

writeFileSync(join(distDir, "index.html"), html, "utf8")
console.log(`client build complete: ${built.outputs.length} asset(s) -> dist/index.html`)
