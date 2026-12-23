import type { SlackUploadDenial, SlackUploadInvalid } from "@moyai/shared"
import type { z } from "zod"
import { WorkspaceError } from "../workspace/messages.js"

export class SlackAccessDenied extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadDenial>, message: string) {
    super(message, 403)
  }
}

export class SlackUploadBadRequest extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadInvalid>, message: string) {
    super(message, 400)
  }
}
