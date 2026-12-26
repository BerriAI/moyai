import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, UPLOAD_CONTENT_TYPE, Upload, uploadError } from "@moyai/shared"
import { api } from "../v2-api"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

type Draft = { key: string; file: File; loaded?: number; uploadId?: string; error?: string }
const emptyDraft = { drafts: [] as Draft[], error: "", operationKey: "" }

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ draft, remove, submitting }: {
  draft: Draft; remove: () => void; submitting: boolean
}) {
  const { file, loaded, error } = draft
  const [src, setSrc] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => {
    if (!IMAGE_EXTENSIONS.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  return <div className="draft-file" data-failed={!!error}>
    {src ? <>
      <button type="button" className="draft-thumbnail" aria-label={`Preview ${file.name}`} onClick={() => setOpen(true)}>
        <img src={src} alt="" />
      </button>
      <ManagementDialog title={file.name} open={open} onOpenChange={setOpen} wide>
        <img className="draft-enlarged" src={src} alt={file.name} />
      </ManagementDialog>
    </> : <FileText aria-hidden size={19} />}
    <div className="draft-info">
      <strong title={file.name}>{file.name}</strong>
      {error ? <span role="alert">{error}</span>
        : loaded === undefined ? <span>{submitting ? "Sending…" : formatSize(file.size)}</span>
        : <progress aria-label={`Uploading ${file.name}`} max={file.size} value={loaded} />}
    </div>
    <button type="button" disabled={submitting && loaded === undefined}
      aria-label={`${loaded === undefined ? "Remove" : "Stop uploading"} ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(submitting: boolean) {
  const [{ drafts, error, operationKey }, draw] = React.useState(emptyDraft)
  // What the composer holds right now. A click can arrive before a finished upload is drawn.
  const live = React.useRef(emptyDraft)
  const set = (change: (held: typeof emptyDraft) => typeof emptyDraft) => draw(live.current = change(live.current))
  const setError = (error: string) => set(held => ({ ...held, error }))
  const requests = React.useRef(new Map<string, XMLHttpRequest>())
  React.useEffect(() => {
    const active = requests.current
    return () => { for (const request of active.values()) request.abort() }
  }, [])

  async function upload({ key, file, uploadId }: Draft) {
    if (uploadId) return uploadId
    const update = (patch: Partial<Draft>) => set(held => ({
      ...held, drafts: held.drafts.map(item => item.key === key ? { ...item, ...patch } : item),
    }))
    const request = new XMLHttpRequest()
    requests.current.set(key, request)
    update({ loaded: 0, error: undefined })
    try {
      request.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`)
      request.setRequestHeader("Content-Type", UPLOAD_CONTENT_TYPE)
      request.responseType = "json"
      request.upload.onprogress = event => update({ loaded: event.loaded })
      await new Promise<void>(resolve => {
        request.onloadend = () => resolve()
        request.send(file)
      })
      if (!request.status) throw new Error("Upload failed. Check your connection and press Send to retry.")
      const result = Upload.safeParse(request.response)
      if (request.status >= 400 || !result.success) throw new Error(request.response?.error || `Upload failed (${request.status}).`)
      update({ uploadId: result.data.id, loaded: undefined })
      return result.data.id
    } catch (error) {
      update({ loaded: undefined, error: error instanceof Error ? error.message : "Upload failed." })
    } finally {
      requests.current.delete(key)
    }
  }

  // Wait for every file, even on failure. A retry reuses completed uploads and the same message key.
  async function prepare() {
    const uploadIds = await Promise.all(drafts.map(upload))
    // Removing a file changes the message key, which cancels the send it was part of.
    if (uploadIds.every(id => id !== undefined) && live.current.operationKey === operationKey) return { uploadIds, operationKey }
  }

  function add(files: File[]) {
    zone.clearFiles()
    if (!files.length) return
    for (const file of files) {
      const issue = uploadError(file)
      if (issue) return setError(`${file.name} — ${issue}`)
    }
    const added = files.map(file => ({ key: crypto.randomUUID(), file }))
    const operationKey = `op-${crypto.randomUUID()}`
    set(held => held.drafts.length + added.length > MAX_UPLOADS
      ? { ...held, error: `Attach up to ${MAX_UPLOADS} files per message.` }
      : { drafts: [...held.drafts, ...added], error: "", operationKey })
  }

  function remove(draft: Draft) {
    requests.current.get(draft.key)?.abort()
    const { uploadId } = live.current.drafts.find(item => item.key === draft.key) ?? draft
    if (uploadId) void api.discardUpload(uploadId).catch(() => {}) // An unsent file also expires on the server.
    const operationKey = `op-${crypto.randomUUID()}`
    set(held => ({ drafts: held.drafts.filter(item => item.key !== draft.key), error: "", operationKey }))
  }

  const zone = useDropzone({
    disabled: submitting, noClick: true, noKeyboard: true, noDragEventsBubbling: true,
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
    paste: onPaste, dropZone, error, pending: zone.isProcessing, hasFiles: drafts.length > 0, prepare,
    clear() { set(() => emptyDraft) },
    open: zone.open,
    input: <input {...zone.getInputProps()} aria-label="Choose files" />,
    button: <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
      <Plus size={19} />
    </button>,
    previews: drafts.length > 0 && <div className="draft-files">
      {drafts.map(draft => <DraftFile key={draft.key} draft={draft} submitting={submitting} remove={() => remove(draft)} />)}
    </div>,
  }
}
