import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"
import { test } from "node:test"
import { gzipSync } from "node:zlib"
import { build } from "esbuild"

// The web app as `npm run build -w @moyai/web` leaves it.
const dist = join(import.meta.dirname, "../packages/web/dist")

/**
 * The most the web app may weigh, in gzipped bytes. A phone downloads, parses and compiles the first load
 * before the first tap works, so growth here is felt as a slow start.
 *
 * Each limit is the size on main when it was recorded plus about 3 percent, so everyday changes pass and a
 * new dependency, or a lazy page pulled into the first load, does not. To change one on purpose: build, run
 * `node --test e2e/web-bundle.test.mjs`, copy the sizes it prints into `recorded`, set each limit about
 * 3 percent above its new total, and say in the pull request what the bytes buy. After a change that
 * shrinks the app, lower the limits the same way so the gain is kept.
 */
const limits = {
  /** The script index.html starts. It and `firstLoad` were raised by 4,100 for the device copy of recent transcripts. */
  script: 378_400,
  /** The stylesheets index.html links. */
  styles: 41_000,
  /**
   * Every script and stylesheet fetched before the app runs: the two above, and what they import by name or preload.
   * A cold Home load in Chromium asks for exactly these before its first idle callback. The pages fetched ahead
   * after that (the transcript, the Markdown parser, Settings) are left out on purpose: the first draw does not
   * wait for them. The app asks for them when the browser reports idle time, or after a few seconds at the latest,
   * so they can still arrive while someone is tapping. They count toward `everything`.
   */
  firstLoad: 419_900,
  /** Every script and stylesheet in the build, which adds the pages and panels loaded when first used or when idle. */
  everything: 1_454_500,
}
/** The sizes the limits were set from (main at 46d52049), used to name the file that grew. */
const recorded = {
  "appearance.js": 375, "index.js": 363_538, "index.css": 39_869,
  "Markdown.js": 105_296, "Transcript.js": 8_821, "ArtifactPanel.js": 5_259, "PullRequestPanel.js": 5_313,
  "KanbanBoard.js": 7_135, "AutomationsPage.js": 10_801, "ArtifactLibrary.js": 3_205, "Skills.js": 6_253,
  "CatalogScope.js": 1_352, "AgentsPanel.js": 988, "ConnectorsPanel.js": 7_457, "Connections.js": 10_889,
  "gatewayActions.js": 852, "useSkillCatalog.js": 505, "useConnectorSignIn.js": 717, "globe.js": 186, "circle-check.js": 162,
  "PromptInput.js": 81_180, "Settings.js": 25_257, "Settings.css": 688, "rfb.js": 54_624,
  "GatewayModelsCard.js": 15_690, "GatewayModelsCard.css": 733, "SessionExecutionSettings.js": 10_128,
  "HarnessSettings.js": 4_781, "HarnessSettings.css": 417, "WorkloadIdentitySettings.js": 3_632,
  "PdfPreview.js": 223_275, "PdfPreview.css": 714, "pdf.worker.js": 398_946,
  "UsageAnalyticsPanel.js": 9_236, "UsageAnalyticsPanel.css": 2_648,
  "MicrosoftTeams.js": 2_325, "WorkspaceIntegrations.js": 2_538,
}

const gzipped = path => gzipSync(readFileSync(join(dist, path)), { level: 9 }).length
/** A file's name without the content hash the build adds, so a file can be followed from one build to the next. */
const plain = path => posix.basename(path).replace(/-[\w-]{8}(\.\w+)$/, "$1")

/** What the build weighs, and which of its files a browser requests for index.html before the app runs any code of its own. */
async function measure() {
  const html = readFileSync(join(dist, "index.html"), "utf8")
  // The build writes this page, so reading its tags by pattern is enough: nothing here decides what is safe to show.
  const tags = [...html.matchAll(/<([a-z]+)\s[^>]*>/gi)].map(([tag, name]) => ({
    name: name.toLowerCase(), rel: /\srel="([^"]*)"/i.exec(tag)?.[1], module: /\stype="module"/i.test(tag),
    path: /\s(?:src|href)="\/([^"]+\.(?:js|css))"/i.exec(tag)?.[1],
  })).filter(tag => tag.path && (tag.name === "script" || (tag.name === "link" && (tag.rel === "stylesheet" || tag.rel === "modulepreload"))))
  const first = new Set(tags.map(tag => tag.path))
  // The browser also fetches what a script imports by name before running it. An `import()` waits until the app asks.
  for (const path of first) {
    if (!path.endsWith(".js")) continue
    const { metafile } = await build({ entryPoints: [join(dist, path)], bundle: false, write: false, metafile: true, logLevel: "silent" })
    for (const output of Object.values(metafile.outputs)) {
      for (const found of output.imports) if (found.kind === "import-statement") first.add(posix.join(posix.dirname(path), found.path))
    }
  }
  const all = new Set([...first, ...readdirSync(join(dist, "assets")).filter(name => /\.(?:js|css)$/.test(name)).map(name => `assets/${name}`)])
  const sizes = new Map([...all].map(path => [path, gzipped(path)]))
  const sum = paths => [...paths].reduce((total, path) => total + sizes.get(path), 0)
  return {
    sizes, first,
    totals: {
      script: sum(tags.filter(tag => tag.name === "script" && tag.module).map(tag => tag.path)),
      styles: sum(tags.filter(tag => tag.rel === "stylesheet").map(tag => tag.path)),
      firstLoad: sum(first),
      everything: sum(all),
    },
  }
}

/** One line per file, largest growth first, so a failure names what to look at. */
function report({ sizes, first }) {
  const rows = [...sizes].map(([path, size]) => ({ path, size, grew: size - (recorded[plain(path)] ?? 0), known: plain(path) in recorded }))
  return rows.sort((a, b) => b.grew - a.grew).map(({ path, size, grew, known }) =>
    `  ${path}: ${size}, ${known ? `${grew < 0 ? "" : "+"}${grew} since recorded` : "new since recorded"}${first.has(path) ? ", in the first load" : ""}`)
}

test("the web app stays within its download budget", async t => {
  assert.ok(existsSync(join(dist, "index.html")), "Build the web app first: npm run build -w @moyai/web")
  const measured = await measure()
  const { totals } = measured
  for (const line of [`gzipped bytes: ${JSON.stringify(totals)}, limits: ${JSON.stringify(limits)}`, ...report(measured)]) t.diagnostic(line)
  assert.ok(totals.script > 0 && totals.styles > 0, "index.html names the app's script and stylesheet")
  for (const [name, limit] of Object.entries(limits)) {
    assert.ok(totals[name] <= limit,
      `The web app got heavier: ${name} is ${totals[name]} gzipped bytes, over its limit of ${limit} by ${totals[name] - limit}.\n${report(measured).join("\n")}\n`
      + "If the growth is intended, follow the comment on `limits` in e2e/web-bundle.test.mjs.")
    // Nothing fails here: a limit left far above the real size would let a later regression through unnoticed.
    if (totals[name] < limit * 0.9) t.diagnostic(`${name} is ${totals[name]}, well under its limit of ${limit}: lower the limit to keep the gain.`)
  }
})
