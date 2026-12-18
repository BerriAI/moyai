import { zipSync } from "fflate"
import { type SkillOperation } from "@moyai/shared"
import { readSkillArchive } from "@moyai/shared/skill-archive"
import { jsonRequest, query, type ManagementRequest } from "./management-request.js"

const hub = "/skill-hub/skills"
const submissions = "/skill-hub/submissions"
const schedule = "/skill-hub/refresh-schedule"

async function upload(input: Extract<SkillOperation, { archive: unknown }>) {
  const { archive } = input
  let bytes: Buffer
  if ("markdown" in archive) {
    const files: Record<string, Uint8Array> = Object.create(null)
    files["SKILL.md"] = Buffer.from(archive.markdown)
    for (const file of archive.files ?? []) {
      if (file.path in files || file.path.split("/").some(part => !part || part === "." || part === ".." || part === "__proto__")) {
        throw new Error("Invalid skill file.")
      }
      files[file.path] = Buffer.from(file.text)
    }
    bytes = Buffer.from(zipSync(files, { level: 0 }))
  } else {
    bytes = Buffer.from(archive.zip_base64, "base64")
  }
  if (bytes.length > 10 * 1024 * 1024) throw new Error("Oversized archive.")
  // The gateway also supports ZIPs with an enclosing folder. Only unpack
  // locally generated archives here. User archives go straight to its validator.
  if ("markdown" in archive) await readSkillArchive(bytes)
  else if (bytes.length < 4 || bytes.readUInt32LE() !== 0x04034b50) throw new Error("Invalid ZIP.")
  const form = new FormData()
  form.set("file", new Blob([new Uint8Array(bytes)], { type: "application/zip" }), "skill.zip")
  if ("metadata" in input && input.metadata) form.set("metadata", JSON.stringify(input.metadata))
  if ("version" in input && input.version) form.set("version", input.version)
  if ("expected_updated_at" in input && input.expected_updated_at) form.set("expected_updated_at", input.expected_updated_at)
  if ("expected_revision" in input) form.set("expected_revision", String(input.expected_revision))
  return form
}

export async function skillRequest(input: SkillOperation): Promise<ManagementRequest> {
  const item = "name" in input ? hub + "/" + input.name : hub
  const proposal = "submission_id" in input ? submissions + "/" + input.submission_id : submissions
  const version = "version_id" in input ? item + "/versions/" + input.version_id : undefined
  const get = (path: string) => ({ path, method: "GET" })
  switch (input.action) {
    case "list": {
      const { action, ...filters } = input
      return get(hub + query(filters))
    }
    case "get": return get(item)
    case "download": return { ...get(item + "/archive"), file: "zip" }
    case "upload": return { path: hub + "/upload", method: "POST", body: await upload(input) }
    case "import": return jsonRequest(hub + "/import", "POST", { ...input.source, version: input.version, metadata: input.metadata })
    case "register_reference": return jsonRequest(hub + "/import", "POST", { ...input.metadata, source: input.source })
    case "scan_archive": return { path: hub + "/scan", method: "POST", body: await upload(input) }
    case "scan_source": {
      const body = new FormData()
      body.set("source", JSON.stringify(input.source))
      return { path: hub + "/scan", method: "POST", body }
    }
    case "update": return jsonRequest(item, "PUT", { ...input.changes, expected_updated_at: input.expected_updated_at })
    case "replace_archive": return { path: item + "/upload", method: "PUT", body: await upload(input) }
    case "refresh": return jsonRequest(item + "/refresh", "POST", {
      ref: input.ref, version: input.version, expected_updated_at: input.expected_updated_at,
    })
    case "publish":
    case "unpublish": return jsonRequest(item + "/" + input.action, "POST", {})
    case "delete": return { path: item, method: "DELETE" }
    case "downloads": return get(item + "/downloads" + query({ cursor: input.cursor, limit: input.limit }))
    case "export_downloads": return { ...get(item + "/downloads/export"), file: "csv" }
    case "versions": return get(item + "/versions" + query({ offset: input.offset, limit: input.limit }))
    case "version": return get(version!)
    case "download_version": return { ...get(version + "/archive"), file: "zip" }
    case "restore": return jsonRequest(version + "/restore", "POST", {
      expected_skill_id: input.expected_skill_id, expected_updated_at: input.expected_updated_at, version: input.version,
    })
    case "submissions": return get(submissions + query({ status: input.status, offset: input.offset, limit: input.limit }))
    case "submission": return get(proposal)
    case "edit_submission": return jsonRequest(proposal, "PUT", { ...input.changes, expected_revision: input.expected_revision })
    case "replace_submission_archive": return { path: proposal + "/upload", method: "PUT", body: await upload(input) }
    case "download_submission": return { ...get(proposal + "/archive"), file: "zip" }
    case "submission_scan": return get(proposal + "/scan")
    case "scan_submission": return jsonRequest(proposal + "/scan", "POST", {})
    case "approve":
    case "withdraw":
    case "reject": return jsonRequest(proposal + "/" + input.action, "PUT", {
      expected_revision: input.expected_revision, reason: input.action === "reject" ? input.reason : undefined,
    })
    case "schedule": return get(schedule)
    case "set_schedule": return jsonRequest(schedule, "POST", { interval_hours: input.interval_hours })
    case "cancel_schedule": return { path: schedule, method: "DELETE" }
  }
}
