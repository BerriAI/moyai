import assert from "node:assert/strict"
import test from "node:test"
import { joinedFaces } from "./faces"

test("a session's faces are its first three teammates, then a count of the rest", () => {
  assert.deepEqual(joinedFaces(["Ana Lee"]), { shown: ["Ana Lee"], more: 0, label: "Joined by Ana Lee" })
  assert.deepEqual(joinedFaces(["Ana Lee", "Ben Ortiz"]), { shown: ["Ana Lee", "Ben Ortiz"], more: 0, label: "Joined by Ana Lee and Ben Ortiz" })
  assert.deepEqual(joinedFaces(["Ana", "Ben", "Cam"]), { shown: ["Ana", "Ben", "Cam"], more: 0, label: "Joined by Ana, Ben and Cam" })
  assert.deepEqual(joinedFaces(["Ana", "Ben", "Cam", "Dee", "Eli"]),
    { shown: ["Ana", "Ben", "Cam"], more: 2, label: "Joined by Ana, Ben, Cam and 2 more" })
})
