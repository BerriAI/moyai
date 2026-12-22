import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, UPLOAD_CONTENT_TYPE, Upload, uploadError } from "@moyai/shared"
import { api, ApiError, type MessageFiles, requestError } from "../v2-api"
import { UploadPreviews } from "./Attachment"
import { errorMessage, ManagementDialog } from "./ManagementUI"
import "./attachment.css"

type Transfer =
  | { request: XMLHttpRequest; done: Promise<void>; loaded: number }
  | { id: string }
  | { error: string }
type Draft = { key: string; file: File; transfer: Transfer }
const emptyDraft = { drafts: [] as Draft[], error: "", operationKey: "" }

function discard({ transfer }: Draft) {
  if ("request" in transfer) transfer.request.abort()
  if ("id" in transfer) void api.discardUpload(transfer.id).catch(() => {}) // Unclaimed drafts also expire.
}

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ draft, remove, submitting }: {
  draft: Draft; remove: () => void; submitting: boolean
}) {
  const { file, transfer } = draft
  const error = "error" in transfer ? transfer.error : undefined
  const uploading = "loaded" in transfer
  const meter = uploading && <progress aria-label={`Uploading ${file.name}`} max={file.size} value={transfer.loaded} />
  const [src, setSrc] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  React.useLayoutEffect(() => {
    if (!IMAGE_EXTENSIONS.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  return <div className="draft-file" data-failed={!!error}>
    {src ? <>
      <div className="draft-thumbnail">
        <button type="button" aria-label={`Preview ${file.name}`} onClick={() => setOpen(true)}>
          <img src={src} alt="" />
        </button>
        {meter}
      </div>
      <ManagementDialog title={file.name} open={open} onOpenChange={setOpen} wide>
        <img className="draft-enlarged" src={src} alt={file.name} />
      </ManagementDialog>
    </> : <FileText aria-hidden size={19} />}
    <div className="draft-info">
      <strong title={file.name}>{file.name}</strong>
      {error ? <span role="alert">{error}</span>
        : uploading && !src ? meter
        : <span>{submitting && !uploading ? "Sending…" : formatSize(file.size)}</span>}
    </div>
    <button type="button" disabled={submitting && !uploading}
      aria-label={`${uploading ? "Stop uploading" : "Remove"} ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(visible: boolean, owner?: string) {
  const [submitting, setSubmitting] = React.useState(false)
  const previews = React.useContext(UploadPreviews)
  const [{ drafts, error }, draw] = React.useState(emptyDraft)
  // What the composer holds right now. A click can arrive before a finished upload is drawn.
  const live = React.useRef(emptyDraft)
  const set = (change: (held: typeof emptyDraft) => typeof emptyDraft) => draw(live.current = change(live.current))
  const setError = (error: string) => set(held => ({ ...held, error }))
  const dispose = React.useEffectEvent(() => {
    const { drafts } = live.current
    live.current = emptyDraft
    // A message already in flight may still claim its drafts after navigation.
    if (!submitting || drafts.some(draft => !("id" in draft.transfer))) drafts.forEach(discard)
  })
  React.useEffect(() => () => dispose(), [])

  function upload(file: File, key: string = crypto.randomUUID()): Draft {
    const update = (transfer: Transfer) => set(held => ({
      ...held, drafts: held.drafts.map(item => item.key === key ? { ...item, transfer } : item),
    }))
    const request = new XMLHttpRequest()
    const done = new Promise<void>(resolve => {
      request.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`)
      request.setRequestHeader("Content-Type", UPLOAD_CONTENT_TYPE)
      if (owner) request.setRequestHeader("X-Moyai-Upload-Owner", owner)
      request.responseType = "json"
      request.upload.onprogress = event => update({ request, done, loaded: event.loaded })
      request.onloadend = () => resolve()
      request.send(file)
    }).then(() => {
      if (!request.status) throw new Error("Upload failed. Check your connection.")
      if (request.status >= 400) throw requestError(request.response, request.status)
      const result = Upload.safeParse(request.response)
      if (!result.success) throw new Error("Invalid upload response.")
      update({ id: result.data.id })
    }).catch(error => update({
      error: error instanceof ApiError && error.status === 409 ? error.message : `${errorMessage(error)} Press Send to retry.`,
    }))
    return { key, file, transfer: { request, done, loaded: 0 } }
  }

  async function prepare() {
    const { operationKey } = live.current
    if (live.current.drafts.some(draft => "error" in draft.transfer)) {
      const retried = live.current.drafts.map(draft =>
        "error" in draft.transfer ? upload(draft.file, draft.key) : draft)
      set(held => ({ ...held, drafts: retried }))
    }
    await Promise.all(live.current.drafts.map(({ transfer }) => "done" in transfer && transfer.done))
    // Removing a file or leaving the session cancels the pending Send.
    if (live.current.operationKey !== operationKey) return
    const files = live.current.drafts
    const uploadIds = files.map(({ transfer }) => "id" in transfer ? transfer.id : undefined)
    if (!uploadIds.every(id => id !== undefined)) return
    if (previews) {
      for (const [id, preview] of previews) if (!preview.deref()) previews.delete(id)
      files.forEach(({ file }, index) => {
        if (IMAGE_EXTENSIONS.test(file.name)) previews.set(uploadIds[index], new WeakRef(file))
      })
    }
    return { files, uploadIds, operationKey }
  }

  async function submit(send: (batch?: MessageFiles) => Promise<void>) {
    if (!live.current.drafts.length) {
      await send()
      return true
    }
    const refreshed = new Set<string>()
    for (;;) {
      const batch = await prepare()
      if (!batch) return false
      const { files, uploadIds, operationKey } = batch
      try {
        await send({ uploadIds, operationKey })
        return true
      } catch (error) {
        for (const id of uploadIds) previews?.delete(id)
        if (live.current.operationKey !== operationKey) {
          files.forEach(discard)
          throw error
        }
        const missing = error instanceof ApiError && error.status === 409 && error.unavailableUploadIds
        if (!missing) throw error
        const expired = files.filter((_, index) => missing.includes(uploadIds[index]))
        if (!expired.length) throw error
        set(held => ({
          ...held,
          drafts: files.map(draft => expired.includes(draft)
            ? { ...draft, transfer: { error: "Attachment expired. Press Send to retry." } } : draft),
        }))
        // Refreshing an evicted draft can evict another. Refresh each at most once per Send.
        if (expired.some(draft => refreshed.has(draft.key))) return false
        for (const draft of expired) refreshed.add(draft.key)
      }
    }
  }

  function add(files: File[]) {
    zone.clearFiles()
    if (!files.length) return
    for (const file of files) {
      const issue = uploadError(file)
      if (issue) return setError(`${file.name} — ${issue}`)
    }
    if (live.current.drafts.length + files.length > MAX_UPLOADS) return setError(`Attach up to ${MAX_UPLOADS} files per message.`)
    const added = files.map(file => upload(file))
    const operationKey = `op-${crypto.randomUUID()}`
    set(held => ({ drafts: [...held.drafts, ...added], error: "", operationKey }))
  }

  function remove(draft: Draft) {
    discard(live.current.drafts.find(item => item.key === draft.key) ?? draft)
    const remaining = live.current.drafts.filter(item => item.key !== draft.key)
    set(() => remaining.length ? { drafts: remaining, error: "", operationKey: `op-${crypto.randomUUID()}` } : emptyDraft)
  }

  const zone = useDropzone({
    disabled: submitting || !visible, preventDropOnDocument: visible, noClick: true, noKeyboard: true, noDragEventsBubbling: true,
    onDrop: add,
    onError: error => setError(error.message),
    async getFilesFromEvent(event) {
      // Reject folders before file-selector recursively reads their contents.
      if ("dataTransfer" in event && event.type === "drop" && event.dataTransfer) {
        if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
          throw new Error("Zip the folder first, then attach the ZIP file.")
        }
      }
      return fromEvent(event)
    },
  })
  // Give the composer first chance at files before Lexical handles the event.
  const { onPaste, onDrop, ...root } = zone.getRootProps()
  const dropZone = {
    ...root, "data-file-drag": zone.isDragActive || undefined,
    onDropCapture(event: React.DragEvent<HTMLElement>) {
      if (event.dataTransfer.types.includes("Files")) onDrop?.(event)
    },
  }

  return {
    submitting, setSubmitting, paste: onPaste, dropZone, error, pending: zone.isProcessing, hasFiles: drafts.length > 0, submit,
    clear() { set(() => emptyDraft) },
    button: <>
      <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
        <Plus size={19} />
      </button>
      <input {...zone.getInputProps()} aria-label="Choose files" />
    </>,
    previews: drafts.length > 0 && <div className="draft-files">
      {drafts.map(draft => <DraftFile key={draft.key} draft={draft} submitting={submitting} remove={() => remove(draft)} />)}
    </div>,
  }
}
