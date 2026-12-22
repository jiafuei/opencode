#!/usr/bin/env bun
// Usage: bun build-web-ui.ts
// Builds the web UI into packages/desktop/target/web. Needs rustup and a C toolchain.
// Port of the `-NoServe -FastRelease` path of packages/desktop/scripts/web.ps1; check that file when an upstream
// change breaks this one.

import { $ } from "bun"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, cp, mkdir, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"

const root = path.join(import.meta.dirname, "packages/desktop")
const scripts = path.join(root, "scripts")
const out = path.join(root, "target/web")
const next = `${out}.next`
const split = path.join(next, ".split")
const exe = process.platform === "win32" ? ".exe" : ""
const wasmTarget = "wasm32-unknown-unknown"
$.cwd(root)

await $`rustup target add ${wasmTarget}`

const meta: { target_directory: string; packages: { id: string; name: string; version: string; manifest_path: string }[] } =
  await $`cargo metadata --locked --format-version 1 --filter-platform ${wasmTarget}`.json()
const target = meta.target_directory
const runeRoot = path.resolve(crateDir("rune-kit-core"), "../..")

// wasm-bindgen's CLI must match the crate's version exactly, so keep our own copy. Does nothing when already installed.
const tools = path.join(target, "tools")
await $`cargo install wasm-bindgen-cli --version ${crate("wasm-bindgen").version} --locked --root ${tools}`

const runeTarget = path.join(target, "rune-cli")
await $`cargo build --locked --release -p rune-cli --target-dir ${runeTarget}`.cwd(runeRoot)
const rune = path.join(runeTarget, `release/rune${exe}`)

const pluginsDir = await buildApp()

await rm(next, { recursive: true, force: true })
await mkdir(split, { recursive: true })

// Split the app into a main module and lazily loaded chunks, then generate the JS glue for the main one.
await $`${rune} split ${path.join(target, wasmTarget, "release/opencode_web.wasm")} --out-dir ${split} --pre-opt`
const splitManifest = path.join(split, "split-manifest.json")
const main = path.join(split, (await Bun.file(splitManifest).json()).main.file)
const appWasm = path.join(next, "app_bg.wasm")
await $`${path.join(tools, `bin/wasm-bindgen${exe}`)} --target web --keep-lld-exports --no-typescript --out-dir ${next} --out-name app ${main}`
await $`bun ${path.join(scripts, "web-warm.mjs")} ${appWasm} ${path.join(root, "apps/web/warm.txt")}`

// Finalizing renames the chunks to their content hashes and stamps the build id into the main module.
await copyFile(appWasm, main)
await $`${rune} split --finalize-manifest ${split}`.env({ ...process.env, RUNE_SPLIT_SKIP_BROTLI: "1" })
await copyFile(main, appWasm)
const manifest = await Bun.file(splitManifest).json()
manifest.main.file = "app_bg.wasm"
const chunks = [manifest.shared, ...manifest.chunks].filter((chunk) => chunk?.file)
for (const chunk of chunks) await copyFile(path.join(split, chunk.file), path.join(next, chunk.file))
for (const entry of [manifest.main, ...chunks]) {
  const bytes = await Bun.file(path.join(next, entry.file)).bytes()
  entry.raw_bytes = bytes.length
  entry.sha256 = createHash("sha256").update(bytes).digest("hex")
}
await Bun.write(path.join(next, "split-manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
await copyFile(path.join(runeRoot, "scripts/web-chunk-loader.mjs"), path.join(next, "chunk-loader.js"))
await rm(split, { recursive: true })

// Modules the page loads on demand. Rune may ship mermaid and spell prebuilt.
await buildGuest("mermaid", crateDir("rune-mermaid"), 67108864)
await buildGuest("spell", crateDir("rune-spell"), 268435456)
await buildGuest("terminal", undefined, 268435456)

// Static assets.
await copyMatching("apps/web/fonts", "fonts", /\.woff2$/)
await copyMatching("apps/desktop/assets/fonts", "fonts", /(-LICENSE|^OpenMono-OFL)\.txt$/)
await copyMatching("apps/web/spell", "spell", /\.(aff|dic|LICENSE\.txt)$/)
await cp(path.join(root, "apps/desktop/assets/sounds"), path.join(next, "sounds"), { recursive: true })
await cp(path.join(root, "apps/web/pwa"), next, { recursive: true })
for (const [from, to] of [
  [path.join(root, "LICENSE"), "LICENSE"],
  [path.join(root, "THIRD_PARTY_NOTICES.md"), "THIRD_PARTY_NOTICES.md"],
  [path.join(root, "apps/desktop/assets/themes.json"), "themes.json"],
  [path.join(root, "features/settings/assets/anomaly-brush.svg.body"), "assets/anomaly-brush.svg.body"],
  [path.join(crateDir("rune-kit-core"), "assets/math/ratex-math.wasm.deflate"), "math/ratex-math.wasm.deflate"],
  [path.join(crateDir("rune-kit-core"), "assets/math/katex-fonts.pack.deflate"), "math/katex-fonts.pack.deflate"],
  [path.join(crateDir("rune-highlights"), "vendor/highlights.wasm"), "highlights.wasm"],
])
  await Bun.write(path.join(next, to), Bun.file(from))
const plugins: { file: string }[] = await Bun.file(path.join(pluginsDir, "index.json")).json()
for (const plugin of plugins)
  await Bun.write(path.join(next, "plugins", plugin.file), Bun.file(path.join(pluginsDir, plugin.file)))
await $`bun ${path.join(scripts, "web-i18n.mjs")} ${path.join(next, "i18n")}`
await $`bun ${path.join(scripts, "web-icons.mjs")} ${crateDir("rune-theme-opencode")} ${path.join(next, "icons")}`

// Last: the page hashes everything staged above.
await $`bun ${path.join(scripts, "web-page.mjs")} ${next}`

await rm(out, { recursive: true, force: true })
await rename(next, out)
console.log(`Built ${out}`)

function crate(name: string) {
  const found = meta.packages.find((item) => item.name === name)
  if (!found) throw new Error(`cargo metadata did not resolve ${name}`)
  return found
}

function crateDir(name: string) {
  return path.dirname(crate(name).manifest_path)
}

// Returns the folder where opencode-desktop's build script wrote the built-in plugins, which only cargo's JSON
// output names.
async function buildApp() {
  const cargo = Bun.spawn(
    [
      ...["cargo", "build", "-p", "opencode-web", "--lib", "--target", wasmTarget, "--release"],
      ...[
        "package.zeno.opt-level=3",
        "package.rune-paint.opt-level=3",
        "package.rune-cpu-boot.opt-level=3",
        'opt-level="z"',
        'lto="thin"',
        "codegen-units=16",
        "debug=0",
        'strip="debuginfo"',
        "incremental=false",
      ].flatMap((option) => ["--config", `profile.release.${option}`]),
      "--message-format=json-render-diagnostics",
    ],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "inherit",
      env: {
        ...process.env,
        ...(process.env.OPENCODE_VERSION ? { OPENCODE_RUNE_VERSION: process.env.OPENCODE_VERSION } : {}),
        // Replaces the wasm32 rustflags in .cargo/config.toml, so the first two repeat them.
        CARGO_ENCODED_RUSTFLAGS: rustflags(
          ...["--cfg", 'getrandom_backend="wasm_js"'],
          ...["-C", "target-feature=+simd128"],
          ...["--cfg", "rune_wasm_split"],
          ...["-C", "link-arg=--emit-relocs"],
          ...["-C", "link-arg=--no-merge-data-segments"],
          ...["-C", "link-arg=-zstack-size=2097152"],
        ),
      },
    },
  )
  const output = await cargo.stdout.text()
  if ((await cargo.exited) !== 0) throw new Error("cargo build of opencode-web failed")
  const desktop = crate("opencode-desktop").id
  const dir = output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((message) => message.reason === "build-script-executed" && message.package_id === desktop)
    .map((message) => path.join(message.out_dir, "web-plugins"))
    .find((dir) => existsSync(path.join(dir, "index.json")))
  if (!dir) throw new Error("cargo did not report the web plugins built by opencode-desktop")
  return dir
}

async function buildGuest(name: string, runeCrate: string | undefined, maxMemory: number) {
  const dest = path.join(next, `${name}.wasm`)
  const prebuilt = runeCrate && path.join(runeCrate, `assets/${name}.wasm`)
  if (prebuilt && existsSync(prebuilt)) return copyFile(prebuilt, dest)
  const manifest = path.join(runeCrate ? runeRoot : root, `tools/${name}-wasm/Cargo.toml`)
  const dir = path.join(target, `${name}-wasm`)
  await $`cargo build --locked --release --target ${wasmTarget} --manifest-path ${manifest} --target-dir ${dir}`.env({
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: rustflags("-C", `link-arg=--max-memory=${maxMemory}`),
  })
  await copyFile(path.join(dir, wasmTarget, `release/${name}_wasm.wasm`), dest)
}

async function copyMatching(from: string, to: string, pattern: RegExp) {
  await mkdir(path.join(next, to), { recursive: true })
  for (const file of (await readdir(path.join(root, from))).filter((file) => pattern.test(file)))
    await copyFile(path.join(root, from, file), path.join(next, to, file))
}

function rustflags(...flags: string[]) {
  return flags.join("\x1f")
}
