import type { SlackUploadDenial, SlackUploadInvalid } from "@moyai/shared"
import type { z } from "zod"
import { WorkspaceError } from "../workspace/messages.js"

export type SlackRoomDenial = "not_in_channel" | "bot_not_in_channel" | "requester_not_in_channel"
  | "unsupported_room" | "restricted_room" | "shared_origin" | "bot_app_missing"

export class SlackAccessDenied extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadDenial>, message: string, readonly room?: SlackRoomDenial) {
    super(message, 403)
  }
}

export class SlackUploadBadRequest extends WorkspaceError {
  constructor(readonly reason: z.infer<typeof SlackUploadInvalid>, message: string) {
    super(message, 400)
  }
}
