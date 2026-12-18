import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, uploadError } from "@moyai/shared"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

type Draft = { key: string; file: File }

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ file, remove, submitting }: { file: File; remove: () => void; submitting: boolean }) {
  const [src, setSrc] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => {
    if (!IMAGE_EXTENSIONS.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  return <div className="draft-file">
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
      <span>{submitting ? "Sending…" : formatSize(file.size)}</span>
    </div>
    <button type="button" disabled={submitting} aria-label={`Remove ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(submitting: boolean) {
  const [drafts, setDrafts] = React.useState<Draft[]>([])
  const [error, setError] = React.useState("")

  function add(files: File[]) {
    zone.clearFiles()
    if (!files.length) return
    for (const file of files) {
      const issue = uploadError(file)
      if (issue) return setError(`${file.name} — ${issue}`)
    }
    const added = files.map(file => ({ key: crypto.randomUUID(), file }))
    setDrafts(held => {
      if (held.length + added.length > MAX_UPLOADS) {
        setError(`Attach up to ${MAX_UPLOADS} files per message.`)
        return held
      }
      setError("")
      return [...held, ...added]
    })
  }

  function remove(key: string) {
    setError("")
    setDrafts(held => held.filter(item => item.key !== key))
  }

  const zone = useDropzone({
    disabled: submitting, noClick: true, noKeyboard: true, noDragEventsBubbling: true,
    onDrop: add,
    onError: err => setError(err.message),
    async getFilesFromEvent(event) {
      if ("dataTransfer" in event && event.type === "drop" && event.dataTransfer) {
        if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
          throw new Error("Zip the folder first, then attach the ZIP file.")
        }
      }
      return fromEvent(event)
    },
  })
  const { onPaste, onDrop, ...root } = zone.getRootProps()
  const dropZone = {
    ...root, "data-file-drag": zone.isDragActive || undefined,
    onDropCapture(event: React.DragEvent<HTMLElement>) {
      if (event.dataTransfer.types.includes("Files")) onDrop?.(event)
    },
  }

  return {
    paste: onPaste, dropZone, error, pending: zone.isProcessing,
    files: drafts.map(d => d.file),
    hasFiles: drafts.length > 0,
    clear() { setDrafts([]); setError("") },
    button: <>
      <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
        <Plus size={19} />
      </button>
      <input {...zone.getInputProps()} aria-label="Choose files" />
    </>,
    previews: drafts.length > 0 && <div className="draft-files">
      {drafts.map(draft => <DraftFile key={draft.key} file={draft.file} submitting={submitting} remove={() => remove(draft.key)} />)}
    </div>,
  }
}
