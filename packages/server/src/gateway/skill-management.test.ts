import assert from "node:assert/strict"
import { zipSync } from "fflate"
import { it } from "node:test"
import { readSkillArchive } from "@moyai/shared/skill-archive"
import { skillActions, skillOperation } from "@moyai/shared"
import { skillRequest } from "./skill-management.js"

it("packages a portable archive and keeps review and version preconditions", async () => {
  const archive = { markdown: "---\nname: notes\ndescription: Notes\n---\nRead guide.md.", files: [{ path: "guide.md", text: "A guide" }] }
  const request = await skillRequest({ action: "replace_submission_archive", submission_id: "pending", expected_revision: 0, archive })
  assert.equal(request.path, "/skill-hub/submissions/pending/upload")
  assert.equal(request.method, "PUT")
  assert.ok(request.body instanceof FormData)
  assert.equal(request.body.get("expected_revision"), "0")
  const file = request.body.get("file")
  assert.ok(file instanceof Blob)
  const result = await readSkillArchive(Buffer.from(await file.arrayBuffer()))
  assert.deepEqual(result.files, ["SKILL.md", "guide.md"])
  assert.equal(result.instructions, archive.markdown)
  await assert.rejects(skillRequest({ action: "upload", archive: { ...archive, files: [{ path: "../invalid", text: "" }] } }))
  const zip = Buffer.from(zipSync({ "notes/SKILL.md": Buffer.from(archive.markdown) }))
  const replacement = { action: "replace_archive", name: "notes", archive: { zip_base64: zip.toString("base64") } }
  assert.ok(!skillOperation.safeParse({ ...replacement, expected_updated_at: null }).success)
  const date = new Date().toISOString()
  assert.ok(!skillOperation.safeParse({ ...replacement, expected_updated_at: " " }).success)
  assert.ok(skillOperation.safeParse({ ...replacement, expected_updated_at: "2026-09-20T09:00:00" }).success)
  const form = (await skillRequest(skillOperation.parse({ ...replacement, expected_updated_at: date }))).body
  assert.ok(form instanceof FormData)
  assert.equal(form.get("expected_updated_at"), date)
  const filePart = form.get("file")
  assert.ok(filePart instanceof Blob)
  assert.deepEqual(Buffer.from(await filePart.arrayBuffer()), zip)
  const review = await skillRequest({ action: "reject", submission_id: "pending", expected_revision: 3, reason: "Needs tests" })
  assert.deepEqual(JSON.parse(String(review.body)), { expected_revision: 3, reason: "Needs tests" })
  const restore = await skillRequest({
    action: "restore", name: "notes", version_id: "older", expected_skill_id: "current", expected_updated_at: null,
  })
  assert.equal(restore.path, "/skill-hub/skills/notes/versions/older/restore")
  assert.deepEqual(JSON.parse(String(restore.body)), { expected_skill_id: "current", expected_updated_at: null })
})

it("offers only applicable review actions and rejects paths or identity overrides", () => {
  assert.ok(skillActions("admin").includes("scan_submission"))
  assert.ok(skillActions("admin").includes("withdraw"))
  assert.ok(!skillActions("member").includes("scan_submission"))
  assert.ok(skillActions("member").includes("withdraw"))
  assert.ok(!skillActions("viewer").includes("withdraw"))
  for (const input of [
    { action: "approve", submission_id: "../skills", expected_revision: 2 },
    { action: "approve", submission_id: "pending" },
    { action: "get", name: "notes", user_id: "other" },
    { action: "import", source: { url: "https://example.org/repo", headers: {} } },
  ]) assert.equal(skillOperation.safeParse(input).success, false)
})
