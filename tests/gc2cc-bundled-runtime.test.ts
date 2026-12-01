import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  expectedRuntimeGraph,
  packAndVerifyGlobalConsumer,
  verifyRuntimeGraph,
} from "../scripts/gc2cc-bundle-runtime"

const fixtures: Array<string> = []
afterEach(() => {
  for (const root of fixtures.splice(0))
    rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "gc2cc-bundle-fixture-"))
  fixtures.push(root)
  const write = (path: string, value: object) =>
    writeFileSync(join(root, path), JSON.stringify(value))
  const pkg = {
    name: "gc2cc-bundle-fixture",
    version: "1.0.0",
    dependencies: { hono: "^4.13.11" },
    bundledDependencies: ["hono"],
    files: ["npm-shrinkwrap.json"],
    scripts: {
      prepare: "node -e \"throw new Error('dev hook must not execute')\"",
    },
  }
  const lock = {
    name: pkg.name,
    version: pkg.version,
    lockfileVersion: 3,
    packages: {
      "": pkg,
      "node_modules/hono": {
        version: "4.13.23",
        resolved: "https://example.invalid/hono.tgz",
        integrity: "sha512-fixture",
      },
      "node_modules/hono/node_modules/leaf": {
        version: "1.0.0",
        resolved: "https://example.invalid/leaf.tgz",
        integrity: "sha512-fixture",
      },
    },
  }
  mkdirSync(join(root, "node_modules/hono/node_modules/leaf"), {
    recursive: true,
  })
  write("package.json", pkg)
  write("npm-shrinkwrap.json", lock)
  write("node_modules/hono/package.json", {
    name: "hono",
    version: "4.13.23",
    dependencies: { leaf: "^1.0.0" },
  })
  write("node_modules/hono/node_modules/leaf/package.json", {
    name: "leaf",
    version: "1.0.0",
  })
  return { root, lock, write }
}

test("bundled tarball installs its exact direct and transitive graph globally with an empty offline cache", () => {
  const { root } = fixture()
  const node =
    process.env.GC2CC_TEST_NODE
    ?? execFileSync("node", ["-p", "process.execPath"], {
      encoding: "utf8",
    }).trim()
  const originalPackage = readFileSync(join(root, "package.json"), "utf8")
  expect(packAndVerifyGlobalConsumer(root, node)).toEndWith(".tgz")
  expect(readFileSync(join(root, "package.json"), "utf8")).toBe(originalPackage)
}, 120_000)

test("consumer verifier detects semver drift and missing transitive nodes", () => {
  const { root, lock, write } = fixture()
  const graph = expectedRuntimeGraph(lock)
  expect(Object.keys(verifyRuntimeGraph(root, graph))).toHaveLength(2)
  write("node_modules/hono/package.json", { name: "hono", version: "4.13.21" })
  expect(() => verifyRuntimeGraph(root, graph)).toThrow("Version drift")
  write("node_modules/hono/package.json", { name: "hono", version: "4.13.23" })
  rmSync(join(root, "node_modules/hono/node_modules/leaf"), { recursive: true })
  expect(() => verifyRuntimeGraph(root, graph)).toThrow("closure differs")
})

test("portable packaging rejects native lifecycles and platform binaries", () => {
  const { root, lock, write } = fixture()
  write("node_modules/hono/package.json", {
    name: "hono",
    version: "4.13.23",
    scripts: { install: "node-gyp rebuild" },
  })
  expect(() => verifyRuntimeGraph(root, expectedRuntimeGraph(lock))).toThrow(
    "native/install",
  )
  write("node_modules/hono/package.json", { name: "hono", version: "4.13.23" })
  writeFileSync(join(root, "node_modules/hono/native.node"), "fixture")
  expect(() => verifyRuntimeGraph(root, expectedRuntimeGraph(lock))).toThrow(
    "platform binary",
  )
})
