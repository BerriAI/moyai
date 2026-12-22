import React from "react"
import Uppy, { type Meta, type UppyFile } from "@uppy/core"
import XHRUpload from "@uppy/xhr-upload"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, UPLOAD_CONTENT_TYPE, Upload, uploadError } from "@moyai/shared"
import { api, ApiError, type MessageFiles } from "../v2-api"
import { UploadPreviews } from "./Attachment"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

type Draft = UppyFile<Meta, Upload>

function createUploader() {
  return new Uppy<Meta, Upload>({
    autoProceed: true,
    // Distinct clipboard images can share a name, size and timestamp.
    onBeforeFileAdded: file => ({ ...file, id: crypto.randomUUID() }),
  }).use(XHRUpload, {
    endpoint(file) {
      const { name } = Array.isArray(file) ? file[0] : file
      return `/api/uploads?name=${encodeURIComponent(name)}`
    },
    formData: false,
    headers: { "Content-Type": UPLOAD_CONTENT_TYPE },
    responseType: "json",
    // POST creates a fresh draft. Avoid automatically replaying the request on connection errors.
    shouldRetry: () => false,
    onAfterResponse(xhr) {
      if (xhr.status >= 400) throw new Error(xhr.response?.error || `Upload failed (${xhr.status}).`)
    },
    getResponseData(xhr) {
      const result = Upload.safeParse(xhr.response)
      if (!result.success) throw new Error("Invalid upload response.")
      return result.data
    },
  })
}

function imageFile(draft: Draft) {
  if (!draft.isRemote && IMAGE_EXTENSIONS.test(draft.name)) return draft.data
}

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ draft, remove, submitting }: {
  draft: Draft; remove: () => void; submitting: boolean
}) {
  const { name, size, progress, error } = draft
  const uploading = !error && !progress.uploadComplete
  const file = imageFile(draft)
  const [src, setSrc] = React.useState<string>()
  React.useLayoutEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  const meter = uploading && <progress aria-label={`Uploading ${name}`} max={size ?? 1} value={progress.bytesUploaded || 0} />
  const [open, setOpen] = React.useState(false)

  return <div className="draft-file" data-failed={!!error}>
    {src ? <>
      <div className="draft-thumbnail">
        <button type="button" aria-label={`Preview ${name}`} onClick={() => setOpen(true)}>
          <img src={src} alt="" />
        </button>
        {meter}
      </div>
      <ManagementDialog title={name} open={open} onOpenChange={setOpen} wide>
        <img className="draft-enlarged" src={src} alt={name} />
      </ManagementDialog>
    </> : <FileText aria-hidden size={19} />}
    <div className="draft-info">
      <strong title={name}>{name}</strong>
      {error ? <span role="alert">{error} Press Send to retry.</span>
        : uploading && !src ? meter
        : <span>{submitting && !uploading ? "Sending…" : formatSize(size ?? 0)}</span>}
    </div>
    <button type="button" disabled={submitting && !uploading}
      aria-label={`${uploading ? "Stop uploading" : "Remove"} ${name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads() {
  const [submitting, setSubmitting] = React.useState(false)
  const [drafts, setDrafts] = React.useState<Draft[]>([])
  const [error, setError] = React.useState("")
  const uploader = React.useRef<ReturnType<typeof createUploader> | null>(null)
  const operation = React.useRef("")
  const previews = React.useContext(UploadPreviews)

  function discard(draft: Draft) {
    const id = draft.response?.body?.id
    if (!id) return
    previews.delete(id)
    void api.discardUpload(id).catch(() => {}) // Unclaimed drafts also expire on the server.
  }

  const dispose = React.useEffectEvent(() => {
    const uppy = uploader.current
    if (!uppy) return
    const files = uppy.getFiles()
    // A message in flight may still claim the drafts after navigation.
    if (!submitting || files.some(file => !file.progress.uploadComplete)) files.forEach(discard)
    uppy.destroy()
    uploader.current = null
  })
  React.useEffect(() => () => dispose(), [])

  async function prepare() {
    const uppy = uploader.current!
    const operationKey = operation.current
    if (uppy.getFiles().some(file => file.error)) await uppy.retryAll()
    // Files can belong to several overlapping batches. Wait for the whole selection.
    const pending = () => uppy.getFiles().some(file => !file.error && !file.progress.uploadComplete)
    if (pending()) await new Promise<void>(resolve => {
      const unsubscribe = uppy.store.subscribe(() => {
        if (operation.current === operationKey && pending()) return
        unsubscribe()
        resolve()
      })
    })
    const files = uppy.getFiles()
    if (!files.length || uploader.current !== uppy || operation.current !== operationKey || files.some(file => file.error)) return
    const uploadIds = files.map(file => file.response?.body?.id)
    if (!uploadIds.every(id => id !== undefined)) return
    previews.clear()
    files.forEach((file, index) => {
      const image = imageFile(file)
      if (image) previews.set(uploadIds[index], new WeakRef(image))
    })
    return { uploadIds, operationKey }
  }

  async function submit(send: (batch?: MessageFiles) => Promise<void>) {
    if (!drafts.length) {
      await send()
      return true
    }
    // Replacing an evicted draft can evict another one. Refresh each file at most once per Send.
    const refreshed = new Set<string>()
    for (;;) {
      const batch = await prepare()
      if (!batch) return false
      try {
        await send(batch)
        return true
      } catch (error) {
        for (const id of batch.uploadIds) previews.delete(id)
        const uppy = uploader.current
        if (!uppy || operation.current !== batch.operationKey || !(error instanceof ApiError) || error.status !== 409) throw error
        const missing = error.unavailableUploadIds
        if (!missing?.length) throw error
        const expired = uppy.getFiles().filter(file => missing.includes(file.response?.body?.id ?? ""))
        if (!expired.length) throw error
        for (const file of expired) {
          uppy.setFileState(file.id, {
            response: undefined, error: "Attachment expired.",
            progress: { uploadStarted: null, bytesUploaded: false, bytesTotal: file.size },
          })
        }
        if (expired.some(file => refreshed.has(file.id))) return false
        for (const file of expired) refreshed.add(file.id)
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
    if (!uploader.current) {
      uploader.current = createUploader().on("state-update", (prev, next) => {
        if (prev.files !== next.files) setDrafts(Object.values(next.files))
      })
    }
    const uppy = uploader.current
    if (uppy.getFiles().length + files.length > MAX_UPLOADS) return setError(`Attach up to ${MAX_UPLOADS} files per message.`)
    setError("")
    operation.current = `op-${crypto.randomUUID()}`
    uppy.addFiles(files.map(data => ({ data, name: data.name, type: data.type })))
  }

  function remove(draft: Draft) {
    const uppy = uploader.current!
    // A click can arrive before a finished upload is drawn.
    discard(uppy.getFile(draft.id))
    operation.current = `op-${crypto.randomUUID()}`
    uppy.removeFile(draft.id)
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
    submitting, setSubmitting, paste: onPaste, dropZone, error, pending: zone.isProcessing, hasFiles: drafts.length > 0, submit,
    clear() {
      uploader.current?.clear()
      setError("")
    },
    button: <>
      <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
        <Plus size={19} />
      </button>
      <input {...zone.getInputProps()} aria-label="Choose files" />
    </>,
    previews: drafts.length > 0 && <div className="draft-files">
      {drafts.map(draft => <DraftFile key={draft.id} draft={draft} submitting={submitting} remove={() => remove(draft)} />)}
    </div>,
  }
}
