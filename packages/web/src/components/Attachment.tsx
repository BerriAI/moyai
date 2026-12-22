import React from "react"
import { Paperclip, RotateCw } from "lucide-react"
import { IMAGE_EXTENSIONS, type Upload } from "@moyai/shared"
import "./attachment.css"

// The first message mounts in a new session. A preview that never mounts must not keep the file alive.
export const UploadPreviews = React.createContext<Map<string, WeakRef<Blob>> | null>(null)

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
  const pending = uploadId ? previews?.get(uploadId) : undefined
  const [local, setLocal] = React.useState<string | null>()
  React.useLayoutEffect(() => {
    if (!uploadId || !pending || !previews?.delete(uploadId)) return
    const file = pending.deref()
    setLocal(file ? URL.createObjectURL(file) : null)
  }, [pending, previews, uploadId])
  // Revoke on load without changing the decoded image's src, or on cleanup if it never loads.
  React.useLayoutEffect(() => {
    if (local) return () => URL.revokeObjectURL(local)
  }, [local])
  const [failed, setFailed] = React.useState(false)
  const preview = IMAGE_EXTENSIONS.test(name)
  if (preview && !failed) return <a href={src} target="_blank" rel="noreferrer" title={name}>
    <img className="attachment-preview" src={pending ? undefined : local ?? src} alt={name} loading={local ? "eager" : "lazy"}
      onLoad={() => { if (local) URL.revokeObjectURL(local) }}
      onError={() => local ? setLocal(null) : setFailed(true)} />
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
