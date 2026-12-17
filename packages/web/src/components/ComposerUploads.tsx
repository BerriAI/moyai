import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, RotateCw, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, Upload, uploadError } from "@moyai/shared"
import { api } from "../v2-api"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

type Draft = { key: string; file: File; upload?: Upload; error?: string }

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ draft, update, remove, disabled }: {
  draft: Draft; update: (key: string, patch: Partial<Draft>) => void; remove: () => void; disabled: boolean
}) {
  const { key, file, upload, error } = draft
  const [src, setSrc] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  const [progress, setProgress] = React.useState(0)
  React.useEffect(() => {
    if (!IMAGE_EXTENSIONS.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  React.useEffect(() => {
    if (upload || error) return
    const request = new XMLHttpRequest()
    request.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`)
    request.setRequestHeader("Content-Type", "application/vnd.moyai.upload")
    request.responseType = "json"
    request.timeout = 120_000
    request.upload.onprogress = event => setProgress(Math.round(100 * event.loaded / file.size))
    request.onload = () => {
      const result = Upload.safeParse(request.response)
      if (request.status === 201 && result.success) update(key, { upload: result.data })
      else update(key, { error: request.response?.error || `Upload failed (${request.status}).` })
    }
    request.onerror = request.ontimeout = () => update(key, { error: "Upload failed. Check your connection." })
    request.send(file)
    return () => request.abort()
  }, [file, key, update, upload, error])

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
      {error ? <span role="alert">{error}</span> : <span role="status">
        <span className="sr-only">{file.name} {upload ? "uploaded" : "uploading"}</span>
        {upload ? formatSize(file.size) : progress < 100 ? `Uploading ${progress}%` : "Saving…"}
      </span>}
    </div>
    {error && <button type="button" aria-label={`Retry ${file.name}`} onClick={() => update(key, { key: crypto.randomUUID(), error: undefined })}>
      <RotateCw size={15} />
    </button>}
    <button type="button" disabled={disabled} aria-label={`Remove ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(submitting: boolean) {
  const [drafts, setDrafts] = React.useState<Draft[]>([])
  const [error, setError] = React.useState("")
  const update = React.useCallback((key: string, patch: Partial<Draft>) => {
    setDrafts(current => current.map(draft => draft.key === key ? { ...draft, ...patch } : draft))
  }, [])

  function add(files: File[]) {
    zone.clearFiles()
    if (!files.length) return
    if (drafts.length + files.length > MAX_UPLOADS) return setError(`Attach up to ${MAX_UPLOADS} files per message.`)
    for (const file of files) {
      const issue = uploadError(file)
      if (issue) return setError(`${file.name} — ${issue}`)
    }
    setError("")
    const added = files.map(file => ({ key: crypto.randomUUID(), file }))
    setDrafts(current => [...current, ...added])
  }

  function remove(draft: Draft) {
    if (draft.upload) void api.discardUpload(draft.upload.id).catch(() => {}) // Abandoned drafts also expire server-side.
    setDrafts(current => current.filter(item => item.key !== draft.key))
    setError("")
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

  const ids = drafts.flatMap(draft => draft.upload ? [draft.upload.id] : [])
  return {
    paste: onPaste, dropZone, error, pending: zone.isProcessing || ids.length !== drafts.length,
    ids: ids.length ? ids : undefined,
    clear() { setDrafts([]); setError("") },
    button: <>
      <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
        <Plus size={19} />
      </button>
      <input {...zone.getInputProps()} aria-label="Choose files" />
    </>,
    previews: drafts.length > 0 && <div className="draft-files">
      {drafts.map(draft => <DraftFile key={draft.key} draft={draft} update={update} disabled={submitting} remove={() => remove(draft)} />)}
    </div>,
  }
}
