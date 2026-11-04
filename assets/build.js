const esbuild = require("esbuild")
const path = require("path")
const fs = require("fs")
const sveltePlugin = require("esbuild-svelte")
const importGlobPlugin = require("esbuild-plugin-import-glob").default

const args = process.argv.slice(2)
const watch = args.includes("--watch")
const deploy = args.includes("--deploy")

let optsClient = {
    entryPoints: ["js/app.js"],
    bundle: true,
    minify: deploy,
    target: "es2020",
    format: "esm",
    conditions: ["svelte", "browser"],
    outdir: "../priv/static/assets",
    logLevel: "info",
    sourcemap: watch ? "inline" : false,
    tsconfig: "./tsconfig.json",
    nodePaths: [path.resolve(__dirname, "node_modules")],
    // web-tree-sitter conditionally imports Node built-ins that are never
    // executed in browser context – mark them as external to avoid bundling errors.
    external: ["fs/promises", "module", "node:fs/promises", "node:module"],
    plugins: [
        importGlobPlugin(),
        sveltePlugin({
            compilerOptions: {dev: !deploy, css: "injected"},
        }),
    ],
}

let optsServer = {
    entryPoints: ["js/server.js"],
    platform: "node",
    bundle: true,
    minify: false,
    target: "node19.6.1",
    conditions: ["svelte"],
    outdir: "../priv/svelte",
    logLevel: "info",
    sourcemap: watch ? "inline" : false,
    tsconfig: "./tsconfig.json",
    nodePaths: [path.resolve(__dirname, "node_modules")],
    plugins: [
        importGlobPlugin(),
        sveltePlugin({
            compilerOptions: {dev: !deploy, generate: "server"},
        }),
    ],
}

// The browser-side formatter runs on the Popcorn WASM runtime (built by the `x_trace_fe_formater`
// project, `mix build` -> `dist/`). Its pre-built artifacts live in the tracked
// `priv/popcorn_runtime` source dir; copy them into `priv/static` so they are
// served at `/popcorn/` (self-contained JS bridge + emulator glue) and `/otp/`
// (BEAM boot files + app tarballs). The worker/emulator files must stay
// co-located because the worker resolves its relatives (beam.wasm,
// beam.emu.mjs) via `import.meta.url`.
async function copyPopcornRuntime() {
    const root = path.resolve(__dirname, "..")
    const src = path.join(root, "priv", "popcorn_runtime")
    const staticDir = path.join(root, "priv", "static")

    if (!fs.existsSync(src)) {
        console.warn(`[popcorn] runtime source not found at ${src}; skipping copy`)
        return
    }

    const popcornOut = path.join(staticDir, "popcorn")
    const otpOut = path.join(staticDir, "otp")
    await fs.promises.mkdir(popcornOut, {recursive: true})

    for (const file of ["index.mjs", "worker.mjs", "beam.emu.mjs", "beam.wasm"]) {
        await fs.promises.copyFile(path.join(src, file), path.join(popcornOut, file))
    }

    await fs.promises.cp(path.join(src, "otp"), otpOut, {recursive: true, force: true})
}

async function main() {
    await copyPopcornRuntime()

    if (watch) {
        const [clientCtx, serverCtx] = await Promise.all([
            esbuild.context(optsClient),
            esbuild.context(optsServer),
        ])
        clientCtx.watch()
        serverCtx.watch()
        process.stdin.on("close", () => process.exit(0))
        process.stdin.resume()
    } else {
        await Promise.all([
            esbuild.build(optsClient),
            esbuild.build(optsServer),
        ])
    }
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
