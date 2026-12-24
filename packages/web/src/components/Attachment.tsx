import React from "react"
import { Paperclip, RotateCw } from "lucide-react"
import { IMAGE_EXTENSIONS, type Upload } from "@moyai/shared"
import { ImagePreview } from "./ImagePreview"
import "./attachment.css"

export function UploadedFiles({ sessionId, seq, files }: { sessionId: string; seq: number; files: Upload[] }) {
  return <div className="message-attachments">
    {files.map(file => {
      const src = `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(file.id)}?seq=${seq}`
      return <Attachment key={file.id} name={file.name} src={src} fallback={src} />
    })}
  </div>
}

export function Attachment({ name, src, fallback }: { name: string; src: string; fallback: string }) {
  const [failed, setFailed] = React.useState(false)
  const preview = IMAGE_EXTENSIONS.test(name)
  if (preview && !failed) return <ImagePreview src={src} name={name}>
    <img className="attachment-preview" src={src} alt={name} loading="lazy" onError={() => setFailed(true)} />
  </ImagePreview>
  return <span className="attachment-file">
    <a href={failed ? fallback : src} download={failed ? undefined : name} target="_blank" rel="noreferrer">
      <Paperclip size={13} />{name}
    </a>
    {failed && <button type="button" aria-label={`Retry preview of ${name}`} onClick={() => setFailed(false)}>
      <RotateCw size={13} />
    </button>}
  </span>
}
