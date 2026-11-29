// esbuild config for the Obsidian plugin bundle.
// `obsidian`, `electron`, and Node builtins MUST stay external: Obsidian
// provides `obsidian` and `electron` itself at runtime, and bundling Node
// builtins into a renderer-process plugin is both unnecessary and broken
// for several of them (e.g. `node:child_process`, used transitively by the
// ACP SDK's process-spawn helpers if any — this plugin spawns subprocesses
// itself via Node's child_process, available because Obsidian desktop runs
// on Electron with nodeIntegration for plugins).
import esbuild from "esbuild";
import process from "node:process";
import { builtinModules } from "node:module";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const builtins = [
  "obsidian",
  "electron",
  "@electron/remote",
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: builtins,
  format: "cjs",
  target: "es2022",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  outfile: "dist/main.js",
  minify: production,
});

if (watch) {
  await context.watch();
} else {
  await context.rebuild();
  await context.dispose();
}

// esbuild's `format: "cjs"` output is still a plain `.js` file. The
// package's own `package.json` sets `"type": "module"` (needed so this
// config file and other tooling can use ESM import/export), and Node
// resolves an extension-less `.js`'s module system from the NEAREST
// package.json up the directory tree — so without an override, `dist/main.js`
// gets loaded as ESM and throws `ReferenceError: module is not defined`.
// Obsidian's own plugin loader is tolerant of this in practice, but any
// Node-based harness that `require()`s the bundle directly (see
// test/fake-obsidian-harness.mjs) is not. Writing this override on every
// build keeps the two in sync regardless of which one builds last.
import { writeFileSync } from "node:fs";
writeFileSync(
  new URL("./dist/package.json", import.meta.url),
  JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
);
