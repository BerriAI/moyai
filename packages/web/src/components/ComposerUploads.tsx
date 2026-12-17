import React from "react"
import { fromEvent } from "file-selector"
import { useDropzone } from "react-dropzone"
import { FileText, Plus, X } from "lucide-react"
import { IMAGE_EXTENSIONS, MAX_UPLOADS, uploadError } from "@moyai/shared"
import { ManagementDialog } from "./ManagementUI"
import "./attachment.css"

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function DraftFile({ file, remove, disabled }: { file: File; remove: () => void; disabled: boolean }) {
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
      <span>{disabled ? "Sending…" : formatSize(file.size)}</span>
    </div>
    <button type="button" disabled={disabled} aria-label={`Remove ${file.name}`} onClick={remove}><X size={16} /></button>
  </div>
}

export function useComposerUploads(submitting: boolean) {
  const [files, setFiles] = React.useState<File[]>([])
  const [error, setError] = React.useState("")
  const uploads = React.useMemo(() => files.length ? { files, operationKey: `op-${crypto.randomUUID()}` } : undefined, [files])

  function add(added: File[]) {
    zone.clearFiles()
    if (!added.length) return
    if (files.length + added.length > MAX_UPLOADS) return setError(`Attach up to ${MAX_UPLOADS} files per message.`)
    for (const file of added) {
      const issue = uploadError(file)
      if (issue) return setError(`${file.name} — ${issue}`)
    }
    setError("")
    setFiles(current => [...current, ...added])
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
    paste: onPaste, dropZone, error, pending: zone.isProcessing, batch: uploads,
    clear() { setFiles([]); setError("") },
    button: <>
      <button type="button" aria-label="Attach files" title="Attach files" disabled={submitting} onClick={zone.open}>
        <Plus size={19} />
      </button>
      <input {...zone.getInputProps()} aria-label="Choose files" />
    </>,
    previews: files.length > 0 && <div className="draft-files">
      {files.map((file, i) => <DraftFile key={`${file.name}-${i}`} file={file} disabled={submitting} remove={() => {
        setFiles(current => current.filter((_, index) => index !== i))
        setError("")
      }} />)}
    </div>,
  }
}
