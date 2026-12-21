import React from "react"
import { Paperclip, RotateCw } from "lucide-react"
import { IMAGE_EXTENSIONS, type Upload } from "@moyai/shared"
import "./attachment.css"

// The first message mounts in a new session. Hand its image files across that transition by upload ID.
export const UploadPreviews = React.createContext(new Map<string, Blob>())

export function usePreviewUrl(file?: Blob) {
  const [url, setUrl] = React.useState<string>()
  React.useLayoutEffect(() => {
    if (!file) return
    const src = URL.createObjectURL(file)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return url
}

export function UploadedFiles({ sessionId, seq, files }: { sessionId: string; seq: number; files: Upload[] }) {
  return <div className="message-attachments">
    {files.map(file => {
      const src = `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(file.id)}?seq=${seq}`
      return <Attachment key={file.id} uploadId={file.id} name={file.name} src={src} fallback={src} />
    })}
  </div>
}

export function Attachment({ name, src, fallback, uploadId }: { name: string; src: string; fallback: string; uploadId?: string }) {
  const previews = React.useContext(UploadPreviews)
  const [local, setLocal] = React.useState(() => uploadId ? previews.get(uploadId) : undefined)
  React.useEffect(() => {
    if (uploadId) previews.delete(uploadId)
  }, [previews, uploadId])
  const previewUrl = usePreviewUrl(local)
  const [failed, setFailed] = React.useState(false)
  const preview = IMAGE_EXTENSIONS.test(name)
  if (preview && !failed) return <a href={src} target="_blank" rel="noreferrer" title={name}>
    <img className="attachment-preview" src={local ? previewUrl : src} alt={name} loading={local ? "eager" : "lazy"}
      onError={() => local ? setLocal(undefined) : setFailed(true)} />
  </a>
  return <span className="attachment-file">
    <a href={failed ? fallback : src} download={failed ? undefined : name} target="_blank" rel="noreferrer">
      <Paperclip size={13} />{name}
    </a>
    {failed && <button type="button" aria-label={`Retry preview of ${name}`} onClick={() => setFailed(false)}>
      <RotateCw size={13} />
    </button>}
  </span>
}
