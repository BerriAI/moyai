import React from "react"
import { Paperclip, RotateCw } from "lucide-react"
import "./attachment.css"

export function Attachment({ name, src, fallback }: { name: string; src: string; fallback: string }) {
  const [failed, setFailed] = React.useState(false)
  const preview = /\.(?:png|jpe?g|gif|webp)$/i.test(name)
  if (preview && !failed) return <a href={src} target="_blank" rel="noreferrer" title={name}>
    <img className="attachment-preview" src={src} alt={name} loading="lazy" onError={() => setFailed(true)} />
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
