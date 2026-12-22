#!/usr/bin/env bun
// Usage: bun build-and-cp.ts [--web-ui]
// Builds the CLI for this machine and installs it to ~/.opencode/bin.
// --web-ui also builds and embeds the web UI, which needs rustup and a C toolchain (build-web-ui.ts).

import { $ } from "bun"
import { copyFile, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import pkg from "./packages/cli/package.json"

const windows = process.platform === "win32"
const binary = windows ? "opencode.exe" : "opencode"
const cli = path.join(import.meta.dirname, "packages/cli")
const dest = path.join(os.homedir(), ".opencode/bin", binary)
const webUi = process.argv.includes("--web-ui")
const version = process.env.OPENCODE_VERSION || pkg.version

console.log(`Building opencode ${version}`)
await $`bun install --filter opencode --filter @opencode/cli`.cwd(import.meta.dirname)
const env = { ...process.env, OPENCODE_VERSION: version }
if (webUi) await $`bun build-web-ui.ts`.cwd(import.meta.dirname).env(env)
await $`bun script/build.ts --single --skip-install ${webUi ? [] : ["--skip-web-ui"]}`.cwd(cli).env(env)

await mkdir(path.dirname(dest), { recursive: true })
// Remove first: Linux refuses to write over a running binary, and macOS kills a signed binary overwritten in place.
await rm(dest, { force: true })
await copyFile(path.join(cli, `dist/cli-${windows ? "windows" : process.platform}-${process.arch}/bin`, binary), dest)
console.log(`Installed ${dest}`)
