import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, UPLOAD_CONTENT_TYPE, Upload, uploadError } from "@moyai/shared"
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
  const [loaded, setLoaded] = React.useState(0)
  React.useEffect(() => {
    if (!IMAGE_EXTENSIONS.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  // Removing the file while it loads unmounts this row, which stops the request.
  React.useEffect(() => {
    if (upload || error) return
    const request = new XMLHttpRequest()
    request.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`)
    request.setRequestHeader("Content-Type", UPLOAD_CONTENT_TYPE)
    request.responseType = "json"
    request.upload.onprogress = event => setLoaded(event.loaded)
    request.onload = () => {
      const result = Upload.safeParse(request.response)
      update(key, result.success ? { upload: result.data } : { error: request.response?.error || `Upload failed (${request.status}).` })
    }
    request.onerror = () => update(key, { error: "Upload failed. Check your connection." })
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
      {error ? <span role="alert">{error}</span>
        : upload ? <span>{disabled ? "Sending…" : formatSize(file.size)}</span>
        : <progress aria-label={`Uploading ${file.name}`} max={file.size} value={loaded} />}
    </div>
    <button type="button" disabled={disabled} aria-label={`${upload || error ? "Remove" : "Stop uploading"} ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(submitting: boolean) {
  const [drafts, setDrafts] = React.useState<Draft[]>([])
  const [error, setError] = React.useState("")
  const pending = drafts.some(draft => !draft.upload)
  const batch = React.useMemo(() => drafts.length && !pending
    ? { uploadIds: drafts.map(draft => draft.upload!.id), operationKey: `op-${crypto.randomUUID()}` } : undefined, [drafts, pending])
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
    setDrafts(current => [...current, ...files.map(file => ({ key: crypto.randomUUID(), file }))])
  }

  function remove(draft: Draft) {
    if (draft.upload) void api.discardUpload(draft.upload.id).catch(() => {}) // An unsent file also expires on the server.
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

  return {
    paste: onPaste, dropZone, error, pending: zone.isProcessing || pending, batch,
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
