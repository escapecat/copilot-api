import { afterEach, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

const fixtures: Array<string> = []

afterEach(() => {
  for (const directory of fixtures.splice(0)) {
    const root = resolve(tmpdir()) + sep
    if (!resolve(directory).startsWith(root)) throw new Error("Unsafe fixture")
    rmSync(directory, { recursive: true, force: true })
  }
})

test("npm packs the explicitly allowed consumer shrinkwrap", () => {
  const directory = mkdtempSync(join(tmpdir(), "gc2cc-pack-lock-"))
  fixtures.push(directory)
  const identity = { name: "gc2cc-lock-fixture", version: "1.0.0" }
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ ...identity, files: ["dist", "npm-shrinkwrap.json"] }),
  )
  const lock = {
    ...identity,
    lockfileVersion: 3,
    packages: { "": identity },
  }
  writeFileSync(join(directory, "npm-shrinkwrap.json"), JSON.stringify(lock))
  mkdirSync(join(directory, "dist"))
  writeFileSync(join(directory, "dist", "main.js"), "export {}\n")
  const node =
    process.env.GC2CC_TEST_NODE
    ?? execFileSync("node", ["-p", "process.execPath"], {
      encoding: "utf8",
    }).trim()
  const npm = [
    join(dirname(node), "node_modules/npm/bin/npm-cli.js"),
    resolve(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find(existsSync)
  expect(npm).toBeDefined()
  const packed = spawnSync(node, [npm!, "pack", "--ignore-scripts", "--json"], {
    cwd: directory,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  })
  expect(packed.status, packed.stderr).toBe(0)
  const archive = join(directory, `${identity.name}-${identity.version}.tgz`)
  expect(existsSync(archive), packed.stdout).toBe(true)
  const actual = execFileSync(
    "tar",
    ["-xOf", archive, "package/npm-shrinkwrap.json"],
    { encoding: "utf8" },
  )
  expect(JSON.parse(actual)).toEqual(lock)
}, 30_000)
