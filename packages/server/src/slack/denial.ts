import type { SlackUploadDenial } from "@moyai/shared"
import type { z } from "zod"
import { WorkspaceError } from "../workspace/messages.js"

export class SlackAccessDenied extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadDenial>, message: string) {
    super(message, 403)
  }
}
