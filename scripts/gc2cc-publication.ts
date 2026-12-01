import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = "escapecat/copilot-api"
const LIMIT = 64 * 1024 * 1024
const ARTIFACT = "gc2cc-publication"
interface Asset {
  name: string
  sha256: string
  size: number
}
export interface Publication {
  schema_version: number
  version: string
  source_sha: string
  original_run_id: string
  assets: Array<Asset>
}
interface Release {
  tag_name: string
  target_commitish: string
  assets: Array<{ name: string; digest: string; size: number }>
}
interface Run {
  id: number
  head_sha: string
  head_branch: string
  status: string
  conclusion: string
  run_attempt: number
}
interface Job {
  name: string
  conclusion: string
  status: string
}
interface Artifact {
  id: number
  name: string
  size_in_bytes: number
  expired: boolean
  created_at: string
}
export interface GitHub {
  api: (
    path: string,
    method?: string,
    fields?: Record<string, string>,
  ) => unknown
  command: (args: Array<string>) => void
}
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T
const digest = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex")
const names = (version: string) => [
  `jeffreycao-copilot-api-${version}.tgz`,
  `jeffreycao-copilot-api-${version}.tgz.sha256`,
]

export function validatePublication(value: Publication): void {
  assert(
    value.schema_version === 1
      && /^\d+\.\d+\.\d+-gc2cc\.\d+$/.test(value.version),
    "Unknown publication schema/version",
  )
  assert(
    /^[a-f0-9]{40}$/.test(value.source_sha)
      && /^\d+$/.test(value.original_run_id),
    "Unknown publication source/run",
  )
  assert.deepEqual(
    value.assets.map((asset) => asset.name).sort(),
    names(value.version).sort(),
    "Unknown publication asset set",
  )
  let total = 0
  for (const asset of value.assets) {
    assert(
      /^[a-f0-9]{64}$/.test(asset.sha256)
        && Number.isSafeInteger(asset.size)
        && asset.size > 0,
      "Invalid publication digest/size",
    )
    total += asset.size
  }
  assert(total <= LIMIT, "Publication exceeds its 64MiB download bound")
}

export function readBundle(directory: string): Publication {
  const manifest = readJson<Publication>(join(directory, "publication.json"))
  validatePublication(manifest)
  assert.deepEqual(
    readdirSync(directory).sort(),
    [...names(manifest.version), "publication.json"].sort(),
    "Unexpected publication artifact contents",
  )
  for (const asset of manifest.assets) {
    const path = join(directory, asset.name)
    assert(
      lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(),
      "Linked/non-file publication artifact",
    )
    assert.equal(
      statSync(path).size,
      asset.size,
      "Publication artifact size mismatch",
    )
    assert.equal(
      digest(path),
      asset.sha256,
      "Publication artifact digest mismatch",
    )
  }
  const [pkg, sha] = names(manifest.version)
  assert.equal(
    readFileSync(join(directory, sha), "utf8"),
    `${manifest.assets.find((asset) => asset.name === pkg)!.sha256}  ${pkg}\n`,
    "Publication digest file mismatch",
  )
  return manifest
}

export function createBundle(
  archive: string,
  version: string,
  source: string,
  run: string,
  directory: string,
): Publication {
  assert.equal(
    basename(archive),
    names(version)[0],
    "Publication filename differs from version",
  )
  mkdirSync(directory)
  const [pkg, sha] = names(version)
  copyFileSync(archive, join(directory, pkg))
  writeFileSync(join(directory, sha), `${digest(archive)}  ${pkg}\n`)
  const manifest: Publication = {
    schema_version: 1,
    version,
    source_sha: source,
    original_run_id: run,
    assets: [pkg, sha].map((name) => ({
      name,
      size: statSync(join(directory, name)).size,
      sha256: digest(join(directory, name)),
    })),
  }
  validatePublication(manifest)
  writeFileSync(join(directory, "publication.json"), JSON.stringify(manifest))
  return readBundle(directory)
}

export function missingAssets(
  manifest: Publication,
  release: Release | null,
): Array<string> {
  validatePublication(manifest)
  if (!release) return manifest.assets.map((asset) => asset.name)
  assert(
    release.tag_name === `gc2cc-v${manifest.version}`
      && release.target_commitish === manifest.source_sha,
    "Existing publication source/tag mismatch",
  )
  for (const existing of release.assets) {
    const expected = manifest.assets.find(
      (asset) => asset.name === existing.name,
    )
    assert(expected, "Unknown existing release asset")
    assert(
      existing.digest === `sha256:${expected.sha256}`
        && existing.size === expected.size,
      "Existing release asset digest/size mismatch; never overwrite",
    )
  }
  return manifest.assets
    .filter(
      (asset) =>
        !release.assets.some((existing) => existing.name === asset.name),
    )
    .map((asset) => asset.name)
}

export function createGitHub(
  run = (args: Array<string>) =>
    execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    }),
): GitHub {
  return {
    api: (path, method = "GET", fields = {}) => {
      const args = ["api", path, "--method", method]
      for (const [name, value] of Object.entries(fields))
        args.push("-f", `${name}=${value}`)
      return JSON.parse(run(args)) as unknown
    },
    command: (args) => {
      run(args)
    },
  }
}
function releaseFor(github: GitHub, version: string): Release | null {
  try {
    return github.api(
      `repos/${REPO}/releases/tags/gc2cc-v${version}`,
    ) as Release
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error ?
        String(error.stderr)
      : ""
    if (stderr.includes("HTTP 404")) return null
    throw new Error("Release outcome is unknown; refusing a create/overwrite")
  }
}
function withTemporary<T>(action: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "gc2cc-publication-"))
  try {
    return action(directory)
  } finally {
    assert.equal(dirname(directory), resolve(tmpdir()))
    rmSync(directory, { recursive: true, force: true })
  }
}
function downloadAssets(
  github: GitHub,
  version: string,
  release: Release,
  manifest?: Publication,
): void {
  assert(
    release.assets.reduce((total, asset) => total + asset.size, 0) <= LIMIT,
    "Remote assets exceed their download bound",
  )
  withTemporary((directory) => {
    for (const asset of release.assets) {
      assert(
        names(version).includes(asset.name)
          && asset.size > 0
          && asset.size <= LIMIT
          && /^sha256:[a-f0-9]{64}$/.test(asset.digest),
        "Unknown remote asset metadata",
      )
      github.command([
        "release",
        "download",
        `gc2cc-v${version}`,
        "--repo",
        REPO,
        "--pattern",
        asset.name,
        "--dir",
        directory,
      ])
      const path = join(directory, asset.name)
      assert.equal(
        statSync(path).size,
        asset.size,
        "Downloaded existing asset size mismatch",
      )
      assert.equal(
        `sha256:${digest(path)}`,
        asset.digest,
        "Downloaded existing asset SHA mismatch",
      )
      const expected = manifest?.assets.find(
        (value) => value.name === asset.name,
      )
      if (expected)
        assert.equal(
          digest(path),
          expected.sha256,
          "Existing asset differs from the original tested bundle",
        )
    }
    if (!manifest && release.assets.length === 2) {
      const [pkg, sha] = names(version)
      const text = readFileSync(join(directory, sha), "utf8").trim()
      const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(text)
      assert(
        match
          && match[1] === digest(join(directory, pkg))
          && basename(match[2]) === pkg,
        "Legacy digest asset does not identify its package",
      )
    }
  })
}

export function inspectPublication(
  github: GitHub,
  version: string,
): "complete" | "missing" | "partial" {
  const release = releaseFor(github, version)
  if (!release) return "missing"
  assert(
    /^[a-f0-9]{40}$/.test(release.target_commitish),
    "Unknown release source",
  )
  downloadAssets(github, version, release)
  if (release.assets.length !== 2) return "partial"
  const runs = github.api(
    `repos/${REPO}/actions/workflows/gc2cc-release.yml/runs?head_sha=${release.target_commitish}&per_page=20`,
  ) as { workflow_runs: Array<Run> }
  const file = github.api(
    `repos/${REPO}/contents/package.json?ref=${release.target_commitish}`,
  ) as { content: string }
  assert.equal(
    (
      JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) as {
        version: string
      }
    ).version,
    version,
    "Release source package version mismatch",
  )
  return (
      runs.workflow_runs.some(
        (run) =>
          run.head_sha === release.target_commitish
          && run.head_branch === "gc2cc/stable"
          && run.conclusion === "success"
          && run.status === "completed",
      )
    ) ?
      "complete"
    : "partial"
}

export function publishBundle(github: GitHub, directory: string): void {
  const manifest = readBundle(directory)
  let release = releaseFor(github, manifest.version)
  const missing = missingAssets(manifest, release)
  if (release) downloadAssets(github, manifest.version, release, manifest)
  if (!release) {
    github.command([
      "release",
      "create",
      `gc2cc-v${manifest.version}`,
      "--repo",
      REPO,
      "--target",
      manifest.source_sha,
      "--title",
      `gc2cc proxy ${manifest.version}`,
      "--notes",
      `Owned validated package. Source: ${manifest.source_sha}. Original run: ${manifest.original_run_id}.`,
    ])
  }
  for (const name of missing)
    github.command([
      "release",
      "upload",
      `gc2cc-v${manifest.version}`,
      join(directory, name),
      "--repo",
      REPO,
    ])
  release = releaseFor(github, manifest.version)
  assert(
    release && missingAssets(manifest, release).length === 0,
    "Publication is not confirmed complete",
  )
  downloadAssets(github, manifest.version, release, manifest)
}

export function eligibleRecovery(run: Run, jobs: Array<Job>): boolean {
  return (
    run.status === "completed"
    && run.conclusion === "failure"
    && run.run_attempt === 1
    && run.head_branch === "gc2cc/stable"
    && jobs.some(
      (job) =>
        job.name === "Validate and stage owned package"
        && job.status === "completed"
        && job.conclusion === "success",
    )
    && jobs.some(
      (job) =>
        job.name === "Publish validated owned package"
        && job.status === "completed"
        && job.conclusion === "failure",
    )
    && jobs.filter((job) => !["success", "skipped"].includes(job.conclusion))
      .length === 1
  )
}
export function validateRecoveryReceipt(
  run: Run,
  artifact: Artifact,
  manifest: Publication,
  version: string,
  now = Date.now(),
): void {
  validatePublication(manifest)
  assert(
    artifact.name === ARTIFACT
      && !artifact.expired
      && artifact.size_in_bytes > 0
      && artifact.size_in_bytes <= LIMIT,
    "Unknown/oversized recovery artifact",
  )
  assert(
    now - Date.parse(artifact.created_at) >= 0
      && now - Date.parse(artifact.created_at) <= 7 * 86400_000,
    "Recovery artifact exceeds seven days",
  )
  assert(
    manifest.version === version
      && manifest.source_sha === run.head_sha
      && manifest.original_run_id === String(run.id),
    "Recovery artifact source/version/run mismatch",
  )
}

export function recordRecoveryIntent(
  github: GitHub,
  run: Run,
  artifact: Artifact,
  manifest: Publication,
): boolean {
  const marker = `<!-- gc2cc-release-recovery:${run.id}:${artifact.id} -->`
  const issues = github.api(
    `repos/${REPO}/issues?state=all&per_page=100`,
  ) as Array<{ body?: string }>
  if (issues.some((issue) => issue.body?.includes(marker))) return false
  assert(issues.length < 100, "Recovery intent history reached its bound")
  github.api(`repos/${REPO}/issues`, "POST", {
    title: `Bounded publication recovery ${manifest.version} run ${run.id}`,
    body: `${marker}\nOne publication-only attempt from successful original build ${run.id}, artifact ${artifact.id}, source ${manifest.source_sha}. Package SHA ${manifest.assets[0].sha256}. Unknown outcomes and later failures require owner investigation; this intent is never cleared automatically.`,
  })
  return true
}

export function reconcilePublication(github: GitHub, version: string): string {
  if (inspectPublication(github, version) === "complete") return "noop"
  return withTemporary((temporary) => {
    const runs = github.api(
      `repos/${REPO}/actions/workflows/gc2cc-release.yml/runs?per_page=20`,
    ) as { workflow_runs: Array<Run> }
    if (runs.workflow_runs.some((run) => run.status !== "completed"))
      return "wait-for-active-publication"
    let selected:
      | { run: Run; artifact: Artifact; manifest: Publication }
      | undefined
    let downloaded = 0
    for (const run of runs.workflow_runs) {
      if (run.status !== "completed" || run.conclusion !== "failure") continue
      const jobs = github.api(
        `repos/${REPO}/actions/runs/${run.id}/jobs?per_page=100`,
      ) as { jobs: Array<Job> }
      if (!eligibleRecovery(run, jobs.jobs)) continue
      const sourceFile = github.api(
        `repos/${REPO}/contents/package.json?ref=${run.head_sha}`,
      ) as { content: string }
      if (
        (
          JSON.parse(
            Buffer.from(sourceFile.content, "base64").toString("utf8"),
          ) as { version: string }
        ).version !== version
      )
        continue
      const artifacts = github.api(
        `repos/${REPO}/actions/runs/${run.id}/artifacts?per_page=100`,
      ) as { artifacts: Array<Artifact> }
      const artifact = artifacts.artifacts.find(
        (value) => value.name === ARTIFACT,
      )
      if (
        !artifact
        || artifact.expired
        || artifact.size_in_bytes > LIMIT
        || Date.now() - Date.parse(artifact.created_at) > 7 * 86400_000
      )
        continue
      downloaded += artifact.size_in_bytes
      assert(downloaded <= LIMIT, "Recovery download budget exceeded")
      const directory = join(temporary, String(run.id))
      github.command([
        "run",
        "download",
        String(run.id),
        "--repo",
        REPO,
        "--name",
        ARTIFACT,
        "--dir",
        directory,
      ])
      assert(
        readdirSync(directory).reduce(
          (total, name) => total + statSync(join(directory, name)).size,
          0,
        ) <= LIMIT,
        "Extracted recovery artifact exceeds its bound",
      )
      const manifest = readBundle(directory)
      if (manifest.version !== version) continue
      validateRecoveryReceipt(run, artifact, manifest, version)
      assert(!selected, "Multiple original publication receipts are ambiguous")
      const release = releaseFor(github, version)
      missingAssets(manifest, release)
      if (release) downloadAssets(github, version, release, manifest)
      selected = { run, artifact, manifest }
    }
    assert(
      selected,
      "No original successful build/publication-only failure receipt; owner intervention required",
    )
    assert(
      recordRecoveryIntent(
        github,
        selected.run,
        selected.artifact,
        selected.manifest,
      ),
      "Recovery intent already exists; owner investigation required",
    )
    github.command([
      "run",
      "rerun",
      String(selected.run.id),
      "--repo",
      REPO,
      "--failed",
    ])
    return "requested-publication-only"
  })
}

export function publicationCommand(
  args: Array<string>,
  github: GitHub,
  outputPath = process.env.GITHUB_OUTPUT,
): void {
  const [mode, first, second, third, fourth, fifth] = args
  if (mode === "stage") createBundle(first, second, third, fourth, fifth)
  else if (mode === "publish") publishBundle(github, first)
  else if (mode === "inspect") {
    const state = inspectPublication(github, first)
    assert(
      state !== "partial",
      "Existing release is incomplete; recover only its original tested artifact",
    )
    assert(outputPath)
    appendFileSync(outputPath, `complete=${state === "complete"}\n`)
  } else if (mode === "reconcile") {
    try {
      console.log(reconcilePublication(github, first))
    } catch {
      const marker = `<!-- gc2cc-release-hold:${first} -->`
      const issues = github.api(
        `repos/${REPO}/issues?state=open&per_page=100`,
      ) as Array<{ body?: string }>
      if (
        !issues.some((issue) => issue.body?.includes(marker))
        && issues.length < 100
      )
        github.api(`repos/${REPO}/issues`, "POST", {
          title: `Owned publication ${first} requires investigation`,
          body: `${marker}\nNo safe unspent publication-only recovery was proven. Inspect the original build/publish jobs, immutable publication artifact and any recovery intent. Do not overwrite assets, rebuild the same version or retry failed/cancelled/unknown validation automatically.`,
        })
      throw new Error("Publication reconciliation is held")
    }
  } else throw new Error("Unknown publication operation")
}
if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    publicationCommand(process.argv.slice(2), createGitHub())
  } catch {
    throw new Error(
      "Owned publication held; never overwrite assets or blindly rerun validation. Inspect the recovery intent and original workflow evidence.",
    )
  }
}
