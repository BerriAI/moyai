import React from "react"
import { AnnotationEditorType, AnnotationMode, getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs"
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs"
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs?worker"
import "./pdf-preview.css"

// Drawn in the page, not a frame: the desktop app and phones have no built-in PDF viewer.
GlobalWorkerOptions.workerPort = new PdfWorker()

export default function PdfPreview({ url, name, onError }: { url: string; name: string; onError: () => void }) {
  const container = React.useRef<HTMLDivElement>(null)
  const failed = React.useRef(onError)
  React.useLayoutEffect(() => { failed.current = onError })
  const [loading, setLoading] = React.useState(true)
  React.useEffect(() => {
    const node = container.current!
    let closed = false
    const eventBus = new EventBus()
    const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: "noopener noreferrer" })
    const viewer = new PDFViewer({
      container: node, eventBus, linkService, removePageBorders: true,
      // Read only: working links, with form values drawn as they are.
      annotationMode: AnnotationMode.ENABLE, annotationEditorMode: AnnotationEditorType.DISABLE,
    })
    linkService.setViewer(viewer)
    // A hidden tab has no width to fit.
    const fit = () => { if (node.clientWidth && viewer.pagesCount) viewer.currentScaleValue = "page-width" }
    eventBus.on("pagesinit", () => { setLoading(false); fit() })
    const resize = new ResizeObserver(fit)
    resize.observe(node)
    const task = getDocument({ url })
    task.promise.then(document => {
      if (closed) return
      viewer.setDocument(document)
      linkService.setDocument(document)
    }).catch(() => { if (!closed) failed.current() })
    return () => {
      closed = true
      resize.disconnect()
      // Clearing the document is how the viewer tears down. Its types leave null out.
      viewer.setDocument(null as never)
      linkService.setDocument(null)
      void task.destroy()
    }
  }, [url])
  return <div className="artifact-pdf">
    {loading && <p className="workspace-note" role="status">Loading file…</p>}
    <div ref={container} className="artifact-pdf-pages" role="document" aria-label={name} tabIndex={0}><div className="pdfViewer" /></div>
  </div>
}
