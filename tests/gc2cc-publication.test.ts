import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import {
  createBundle,
  createGitHub,
  eligibleRecovery,
  inspectPublication,
  missingAssets,
  publicationCommand,
  publishBundle,
  readBundle,
  reconcilePublication,
  validatePublication,
  validateRecoveryReceipt,
  type GitHub,
} from "../scripts/gc2cc-publication"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "gc2cc-publication-fixture-"))
  roots.push(root)
  const version = "2.10.1-gc2cc.3",
    source = "a".repeat(40)
  const archive = join(root, `jeffreycao-copilot-api-${version}.tgz`)
  writeFileSync(archive, "original fully tested package fixture bytes")
  const directory = join(root, "bundle")
  const manifest = createBundle(archive, version, source, "17", directory)
  const run = {
    id: 17,
    head_sha: source,
    head_branch: "gc2cc/stable",
    status: "completed",
    conclusion: "failure",
    run_attempt: 1,
  }
  const jobs = [
    {
      name: "Inspect current owned publication",
      status: "completed",
      conclusion: "success",
    },
    {
      name: "Validate and stage owned package",
      status: "completed",
      conclusion: "success",
    },
    {
      name: "Publish validated owned package",
      status: "completed",
      conclusion: "failure",
    },
  ]
  const artifact = {
    id: 5,
    name: "gc2cc-publication",
    size_in_bytes: 4096,
    expired: false,
    created_at: new Date().toISOString(),
  }
  let release: {
    tag_name: string
    target_commitish: string
    assets: Array<{ name: string; digest: string; size: number }>
  } | null = null
  const issues: Array<{ body: string }> = [],
    events: Array<string> = []
  const controls = {
    noArtifact: false,
    corruptDownload: false,
    uncertainRerun: false,
    uncertainUpload: false,
  }
  const github: GitHub = {
    api: (path, method, fields) => {
      if (path.includes("/releases/tags/")) {
        if (!release)
          throw Object.assign(new Error("not found"), { stderr: "HTTP 404" })
        return release
      }
      if (path.includes("/contents/package.json"))
        return {
          content: Buffer.from(JSON.stringify({ version })).toString("base64"),
        }
      if (path.includes("/actions/workflows/")) return { workflow_runs: [run] }
      if (path.includes("/jobs?")) return { jobs }
      if (path.includes("/artifacts?"))
        return { artifacts: controls.noArtifact ? [] : [artifact] }
      if (path.includes("/issues?")) return issues
      if (path.endsWith("/issues") && method === "POST") {
        issues.push({ body: fields!.body })
        events.push("intent")
        return { number: issues.length }
      }
      throw new Error(`Unknown fixture API: ${path}`)
    },
    command: (args) => {
      if (args[0] === "release" && args[1] === "create") {
        events.push("create")
        release = {
          tag_name: `gc2cc-v${version}`,
          target_commitish: source,
          assets: [],
        }
        return
      }
      if (args[0] === "release" && args[1] === "upload") {
        expect(args).not.toContain("--clobber")
        const name = basename(args[3])
        events.push(`upload:${name}`)
        const expected = manifest.assets.find((asset) => asset.name === name)!
        release!.assets.push({
          name,
          digest: `sha256:${expected.sha256}`,
          size: expected.size,
        })
        if (controls.uncertainUpload) {
          controls.uncertainUpload = false
          throw new Error("unknown upload response")
        }
        return
      }
      if (args[0] === "release" && args[1] === "download") {
        const name = args[args.indexOf("--pattern") + 1],
          destination = args[args.indexOf("--dir") + 1]
        copyFileSync(join(directory, name), join(destination, name))
        if (controls.corruptDownload)
          writeFileSync(join(destination, name), "corrupt")
        events.push("download")
        return
      }
      if (args[0] === "run" && args[1] === "download") {
        const destination = args[args.indexOf("--dir") + 1]
        mkdirSync(destination)
        for (const name of readdirSync(directory))
          copyFileSync(join(directory, name), join(destination, name))
        events.push("artifact")
        return
      }
      if (args[0] === "run" && args[1] === "rerun") {
        expect(args).toContain("--failed")
        events.push("rerun")
        if (controls.uncertainRerun) throw new Error("unknown rerun response")
        return
      }
      throw new Error("Unknown fixture command")
    },
  }
  return {
    root,
    archive,
    directory,
    version,
    manifest,
    run,
    jobs,
    artifact,
    github,
    controls,
    events,
    issues,
    remote: () => release!,
    setRemote: (value: NonNullable<typeof release>) => {
      release = value
    },
  }
}

test("immutable publication receipt binds the tested bytes/source/version/run", () => {
  const f = fixture()
  expect(readBundle(f.directory)).toEqual(f.manifest)
  validateRecoveryReceipt(f.run, f.artifact, f.manifest, f.version)
  for (const value of [
    { ...f.manifest, schema_version: 0 },
    { ...f.manifest, source_sha: "unknown" },
    { ...f.manifest, original_run_id: "unknown" },
    { ...f.manifest, assets: [] },
    {
      ...f.manifest,
      assets: f.manifest.assets.map((asset) => ({
        ...asset,
        size: 65 * 1024 * 1024,
      })),
    },
  ])
    expect(() => validatePublication(value)).toThrow()
  expect(() =>
    validateRecoveryReceipt(
      f.run,
      { ...f.artifact, expired: true },
      f.manifest,
      f.version,
    ),
  ).toThrow()
  expect(() =>
    validateRecoveryReceipt(
      f.run,
      { ...f.artifact, created_at: "2000-01-01" },
      f.manifest,
      f.version,
    ),
  ).toThrow()
  expect(() =>
    validateRecoveryReceipt(
      f.run,
      f.artifact,
      { ...f.manifest, original_run_id: "18" },
      f.version,
    ),
  ).toThrow()
  writeFileSync(join(f.directory, f.manifest.assets[0].name), "tampered")
  expect(() => readBundle(f.directory)).toThrow()
})

test("publication only fills missing assets; existing bytes are downloaded and never clobbered", () => {
  const f = fixture()
  f.controls.uncertainUpload = true
  expect(() => publishBundle(f.github, f.directory)).toThrow("unknown upload")
  publishBundle(f.github, f.directory)
  expect(f.events.filter((event) => event.startsWith("upload:"))).toHaveLength(
    2,
  )
  expect(missingAssets(f.manifest, f.remote())).toEqual([])
  const count = f.events.filter((event) => event.startsWith("upload:")).length
  publishBundle(f.github, f.directory)
  expect(f.events.filter((event) => event.startsWith("upload:")).length).toBe(
    count,
  )
  f.remote().assets[0].digest = `sha256:${"0".repeat(64)}`
  expect(() => publishBundle(f.github, f.directory)).toThrow("never overwrite")
})

test("legacy complete publication is a read-only no-op, not a rebuild", () => {
  const f = fixture()
  publishBundle(f.github, f.directory)
  f.run.conclusion = "success"
  f.events.length = 0
  expect(inspectPublication(f.github, f.version)).toBe("complete")
  expect(reconcilePublication(f.github, f.version)).toBe("noop")
  publicationCommand(["inspect", f.version], f.github, join(f.root, "output"))
  expect(readFileSync(join(f.root, "output"), "utf8")).toContain(
    "complete=true",
  )
  expect(f.events.every((event) => event === "download")).toBe(true)
  f.controls.corruptDownload = true
  expect(() => inspectPublication(f.github, f.version)).toThrow("mismatch")
})

test("only successful original build plus the sole failed publish job is eligible", () => {
  const f = fixture()
  expect(eligibleRecovery(f.run, f.jobs)).toBe(true)
  for (const conclusion of ["failure", "cancelled", "unknown"]) {
    const jobs = f.jobs.map((job) =>
      job.name.startsWith("Validate") ? { ...job, conclusion } : job,
    )
    expect(eligibleRecovery(f.run, jobs)).toBe(false)
  }
  expect(eligibleRecovery({ ...f.run, run_attempt: 2 }, f.jobs)).toBe(false)
  expect(
    eligibleRecovery({ ...f.run, head_branch: "unreviewed" }, f.jobs),
  ).toBe(false)
})

test("an active publication is left alone before any artifact or recovery intent", () => {
  const f = fixture()
  f.run.status = "in_progress"
  expect(reconcilePublication(f.github, f.version)).toBe(
    "wait-for-active-publication",
  )
  expect(f.events).toEqual([])
  expect(f.issues).toEqual([])
})

test("same-version recovery durably records intent before retrying only the original failed publish job", () => {
  const f = fixture()
  expect(reconcilePublication(f.github, f.version)).toBe(
    "requested-publication-only",
  )
  expect(f.events.indexOf("intent")).toBeLessThan(f.events.indexOf("rerun"))
  expect(() => reconcilePublication(f.github, f.version)).toThrow(
    "intent already exists",
  )
  expect(f.events.filter((event) => event === "rerun")).toHaveLength(1)
  const unknown = fixture()
  unknown.controls.uncertainRerun = true
  expect(() => reconcilePublication(unknown.github, unknown.version)).toThrow(
    "unknown rerun",
  )
  expect(() => reconcilePublication(unknown.github, unknown.version)).toThrow(
    "intent already exists",
  )
  expect(unknown.events.filter((event) => event === "rerun")).toHaveLength(1)
})

test("legacy partial without original immutable receipt holds; mismatches cannot queue recovery", () => {
  const f = fixture()
  f.controls.noArtifact = true
  expect(() => reconcilePublication(f.github, f.version)).toThrow(
    "No original successful",
  )
  expect(() => publicationCommand(["reconcile", f.version], f.github)).toThrow(
    "held",
  )
  expect(f.events).not.toContain("rerun")
  expect(f.issues[0].body).toContain("gc2cc-release-hold")
  const mismatch = fixture()
  mismatch.setRemote({
    tag_name: `gc2cc-v${mismatch.version}`,
    target_commitish: "b".repeat(40),
    assets: [],
  })
  expect(() => reconcilePublication(mismatch.github, mismatch.version)).toThrow(
    "source/tag mismatch",
  )
  expect(mismatch.events).not.toContain("rerun")
})

test("an uncertain durable intent response cannot reach a recovery effect", () => {
  const f = fixture()
  const original = f.github.api
  f.github.api = (path, method, fields) => {
    if (path.endsWith("/issues") && method === "POST")
      throw new Error("unknown ledger acknowledgement")
    return original(path, method, fields)
  }
  expect(() => reconcilePublication(f.github, f.version)).toThrow(
    "unknown ledger",
  )
  expect(f.events).not.toContain("rerun")
})

test("GitHub adapter preserves arguments and CLI stage never requires a live API", () => {
  const calls: Array<Array<string>> = []
  const github = createGitHub((args) => {
    calls.push(args)
    return "{}"
  })
  github.api("fixture", "POST", { source: "original" })
  github.command(["fixture", "--failed"])
  expect(calls[0]).toEqual([
    "api",
    "fixture",
    "--method",
    "POST",
    "-f",
    "source=original",
  ])
  expect(calls[1]).toEqual(["fixture", "--failed"])
  const f = fixture()
  publicationCommand(
    [
      "stage",
      f.archive,
      f.version,
      f.manifest.source_sha,
      "17",
      join(f.root, "new"),
    ],
    f.github,
  )
  expect(readBundle(join(f.root, "new"))).toEqual(f.manifest)
  publicationCommand(["publish", f.directory], f.github)
  expect(() => publicationCommand(["unknown"], f.github)).toThrow(
    "Unknown publication operation",
  )
  expect(
    createHash("sha256").update(readFileSync(f.archive)).digest("hex"),
  ).toBe(f.manifest.assets[0].sha256)
})
