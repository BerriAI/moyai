import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, UPLOAD_CONTENT_TYPE, Upload, uploadError } from "@moyai/shared"
import { api } from "../v2-api"
import type { ComposerDraft, DraftUpload } from "./composerDraft"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ draft, remove, submitting }: {
  draft: DraftUpload; remove: () => void; submitting: boolean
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

export function useComposerUploads(composer: ComposerDraft) {
  const { files, fileError, submitting } = React.useSyncExternalStore(composer.subscribe, composer.get)
  const setError = (fileError: string) => composer.update(() => ({ fileError }))

  // A file starts uploading as soon as it is attached. Send joins a transfer that is still running and retries
  // one that failed.
  function upload({ key, file, uploadId }: DraftUpload): Promise<string | undefined> {
    if (uploadId) return Promise.resolve(uploadId)
    const running = composer.transfers.get(key)
    if (running) return running.done
    const update = (patch: Partial<DraftUpload>) => composer.update(held => ({
      files: held.files.map(item => item.key === key ? { ...item, ...patch } : item),
    }))
    const request = new XMLHttpRequest()
    update({ loaded: 0, error: undefined })
    const done = new Promise<void>(resolve => {
      request.open("POST", `/api/uploads?name=${encodeURIComponent(file.name)}`)
      request.setRequestHeader("Content-Type", UPLOAD_CONTENT_TYPE)
      request.responseType = "json"
      request.upload.onprogress = event => update({ loaded: event.loaded })
      request.onloadend = () => resolve()
      request.send(file)
    }).then(() => {
      if (!request.status) throw new Error("Upload failed. Check your connection and press Send to retry.")
      const result = Upload.safeParse(request.response)
      if (request.status >= 400 || !result.success) throw new Error(request.response?.error || `Upload failed (${request.status}).`)
      update({ uploadId: result.data.id, loaded: undefined })
      return result.data.id
    }).catch((error: unknown) => {
      update({ loaded: undefined, error: error instanceof Error ? error.message : "Upload failed." })
      return undefined
    }).finally(() => composer.transfers.delete(key))
    composer.transfers.set(key, { request, done })
    return done
  }

  // Wait for every file, even on failure. A retry reuses completed uploads and the same message key.
  // The server drops an unsent file after a day, or sooner once the person has many newer ones. A send it refuses
  // for that reason prepares `again`: every file goes up once more, as a new message.
  async function prepare(again = false) {
    if (again) {
      for (const { uploadId } of composer.get().files) if (uploadId) void api.discardUpload(uploadId).catch(() => {})
      composer.update(held => ({
        files: held.files.map(item => ({ ...item, uploadId: undefined })), operationKey: `op-${crypto.randomUUID()}`,
      }))
    }
    const { files, operationKey } = composer.get()
    const uploadIds = await Promise.all(files.map(upload))
    // Removing a file changes the message key, which cancels the send it was part of.
    if (uploadIds.every(id => id !== undefined) && composer.get().operationKey === operationKey) return { uploadIds, operationKey }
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
    composer.update(held => held.files.length + added.length > MAX_UPLOADS
      ? { fileError: `Attach up to ${MAX_UPLOADS} files per message.` }
      : { files: [...held.files, ...added], fileError: "", operationKey })
    const kept = composer.get().files
    for (const draft of added) if (kept.includes(draft)) void upload(draft)
  }

  function remove(draft: DraftUpload) {
    composer.transfers.get(draft.key)?.request.abort()
    const { uploadId } = composer.get().files.find(item => item.key === draft.key) ?? draft
    if (uploadId) void api.discardUpload(uploadId).catch(() => {}) // An unsent file also expires on the server.
    const operationKey = `op-${crypto.randomUUID()}`
    composer.update(held => ({ files: held.files.filter(item => item.key !== draft.key), fileError: "", operationKey }))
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
    paste: onPaste, dropZone, error: fileError, pending: zone.isProcessing, hasFiles: files.length > 0, prepare,
    open: zone.open,
    input: <input {...zone.getInputProps()} aria-label="Choose files" />,
    button: <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
      <Plus size={19} />
    </button>,
    previews: files.length > 0 && <div className="draft-files">
      {files.map(draft => <DraftFile key={draft.key} draft={draft} submitting={submitting} remove={() => remove(draft)} />)}
    </div>,
  }
}
