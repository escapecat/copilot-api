import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

interface RuntimeEntry {
  version: string
  resolved?: string
  integrity?: string
  dev?: boolean
  optional?: boolean
  os?: unknown
  cpu?: unknown
}
interface RuntimeLock {
  name: string
  version: string
  packages: Record<string, RuntimeEntry>
}
interface PackageMetadata {
  name: string
  version: string
  dependencies: Record<string, string>
  bundledDependencies: Array<string>
  bin?: Record<string, string>
  os?: unknown
  cpu?: unknown
  libc?: unknown
  scripts?: Record<string, string>
}
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T

export function expectedRuntimeGraph(
  lock: RuntimeLock,
): Record<string, RuntimeEntry> {
  return Object.fromEntries(
    Object.entries(lock.packages).filter(([path, value]) => path && !value.dev),
  )
}

export function verifyRuntimeGraph(
  root: string,
  expected: Record<string, RuntimeEntry>,
): Record<string, string> {
  const found: Record<string, string> = {}
  const inspectFiles = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue
      assert(!entry.isSymbolicLink(), `Review symlink: ${entry.name}`)
      const path = join(directory, entry.name)
      if (entry.isDirectory()) inspectFiles(path)
      else
        assert(
          !/\.(node|dll|so|dylib|exe)$/i.test(entry.name),
          `Review platform binary: ${path}`,
        )
    }
  }
  const inspectModules = (directory: string): void => {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue
      const path = join(directory, entry.name)
      assert(entry.isDirectory(), `Review non-directory runtime: ${path}`)
      if (entry.name.startsWith("@")) {
        inspectModules(path)
        continue
      }
      const pkg = readJson<PackageMetadata>(join(path, "package.json"))
      const key = relative(root, path).replaceAll("\\", "/")
      assert(expected[key], `Unexpected bundled package: ${key}`)
      assert.equal(pkg.version, expected[key].version, `Version drift: ${key}`)
      assert(
        !pkg.os && !pkg.cpu && !pkg.libc,
        `Review platform restriction: ${key}`,
      )
      assert(
        !pkg.scripts?.preinstall
          && !pkg.scripts?.install
          && !pkg.scripts?.postinstall,
        `Review native/install lifecycle: ${key}`,
      )
      found[key] = pkg.version
      inspectFiles(path)
      inspectModules(join(path, "node_modules"))
    }
  }
  inspectModules(join(root, "node_modules"))
  assert.deepEqual(
    Object.keys(found).sort(),
    Object.keys(expected).sort(),
    "Bundled runtime closure differs from the consumer lock",
  )
  return found
}

export function packAndVerifyGlobalConsumer(
  root: string,
  node = process.execPath,
): string {
  const pkg = readJson<PackageMetadata>(join(root, "package.json"))
  const lock = readJson<RuntimeLock>(join(root, "npm-shrinkwrap.json"))
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.version, pkg.version)
  assert.deepEqual(
    [...pkg.bundledDependencies].sort(),
    Object.keys(pkg.dependencies).sort(),
    "Every direct runtime dependency must be bundled",
  )
  const expected = expectedRuntimeGraph(lock)
  for (const [path, entry] of Object.entries(expected)) {
    assert(
      entry.version && entry.resolved && entry.integrity,
      `Unpinned: ${path}`,
    )
    assert(
      !entry.os && !entry.cpu && !entry.optional,
      `Review platform node: ${path}`,
    )
  }
  verifyRuntimeGraph(root, expected)
  const npm = [
    join(dirname(node), "node_modules/npm/bin/npm-cli.js"),
    resolve(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find(existsSync)
  assert(npm, "The selected Node runtime must include npm")
  const temporary = mkdtempSync(join(tmpdir(), "gc2cc-bundled-consumer-"))
  const packagePath = join(root, "package.json")
  const sourcePackageBytes = readFileSync(packagePath)
  const run = (args: Array<string>, cwd = root) =>
    execFileSync(node, [npm, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    })
  try {
    const scripts = { ...pkg.scripts }
    delete scripts.prepare
    delete scripts.prepack
    delete scripts.postpack
    const packedPkg = { ...pkg, scripts } as Record<string, unknown>
    delete packedPkg.devDependencies
    delete packedPkg.workspaces
    writeFileSync(packagePath, JSON.stringify(packedPkg, null, 2))
    const packed = JSON.parse(
      run([
        "pack",
        "--ignore-scripts",
        "--json",
        "--offline",
        "--update-notifier=false",
        "--cache",
        join(temporary, "pack-cache"),
      ]),
    ) as Array<{ filename: string }>
    const archive = resolve(root, packed[0].filename)
    const prefix = join(temporary, "global")
    run(
      [
        "install",
        "--global",
        "--prefix",
        prefix,
        "--ignore-scripts",
        "--offline",
        "--registry",
        "http://127.0.0.1:9/",
        "--no-audit",
        "--no-fund",
        "--update-notifier=false",
        "--cache",
        join(temporary, "empty-install-cache"),
        archive,
      ],
      temporary,
    )
    const installedRoot = join(
      prefix,
      ...(process.platform === "win32" ? [] : ["lib"]),
      "node_modules",
      ...pkg.name.split("/"),
    )
    assert.equal(
      readJson<PackageMetadata>(join(installedRoot, "package.json")).version,
      pkg.version,
    )
    verifyRuntimeGraph(installedRoot, expected)
    for (const entry of Object.values(pkg.bin ?? {})) {
      execFileSync(
        node,
        [
          join(installedRoot, entry),
          `--api-home=${join(temporary, "api-home")}`,
          "--help",
        ],
        {
          cwd: temporary,
          timeout: 30_000,
          windowsHide: true,
          stdio: "pipe",
        },
      )
    }
    return archive
  } finally {
    writeFileSync(packagePath, sourcePackageBytes)
    assert(dirname(temporary) === resolve(tmpdir()), "Unsafe fixture cleanup")
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  console.log(packAndVerifyGlobalConsumer(resolve(process.argv[2] ?? ".")))
}
