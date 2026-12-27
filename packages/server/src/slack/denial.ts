import type { SlackUploadDenial, SlackUploadInvalid } from "@moyai/shared"
import type { z } from "zod"
import { WorkspaceError } from "../workspace/messages.js"

export type SlackMembershipGap = "not_in_channel" | "requester_not_in_channel"

export class SlackAccessDenied extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadDenial>, message: string, readonly gap?: SlackMembershipGap) {
    super(message, 403)
  }
}

export class SlackUploadBadRequest extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadInvalid>, message: string) {
    super(message, 400)
  }
}
