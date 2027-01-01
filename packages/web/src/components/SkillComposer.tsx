import React from "react"
import { ExternalLink } from "lucide-react"
import { skillNameFromTitle } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, ManagementDialog, errorMessage } from "./ManagementUI"

interface SkillComposerProps {
  hubUrl?: string
  onSaved: (name: string, pending: boolean) => void
  onCancel: () => void
  /** Other ways to add a skill, shown beside Write when the account can import. */
  importModes?: string[]
  onImport?: (mode: string, draft: ComposerDraft) => void
  /** What was written before switching to an import choice and back. */
  draft?: ComposerDraft
}
export interface ComposerDraft { title: string; description: string; body: string }

const blocks = [
  { label: "Text", hint: "Aa", tag: "p" },
  { label: "Heading 1", hint: "H1", tag: "h1" },
  { label: "Heading 2", hint: "H2", tag: "h2" },
  { label: "Bulleted list", hint: "•", tag: "li" },
  { label: "Code block", hint: "</>", tag: "pre" },
  { label: "Divider", hint: "—", tag: "hr" },
] as const

// A Notion-style draft in a modal dialog: a titled page with markdown shortcuts
// and a slash menu, saved to the LiteLLM Skills Hub as SKILL.md on ⌘S or Save.
export function SkillComposer({ hubUrl, onSaved, onCancel, importModes, onImport, draft }: SkillComposerProps) {
  const pageRef = React.useRef<HTMLDivElement>(null)
  const titleRef = React.useRef<HTMLDivElement>(null)
  const descriptionRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const [name, setName] = React.useState(draft ? skillNameFromTitle(draft.title) : "")
  const [menu, setMenu] = React.useState<{ block: Element; index: number } | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")

  // The dialog mounts its content after this component, so each field restores the draft as it appears.
  const restore = (ref: React.RefObject<HTMLDivElement | null>, fill: (element: HTMLDivElement, draft: ComposerDraft) => void) =>
    React.useCallback((element: HTMLDivElement | null) => {
      ref.current = element
      if (element && draft) fill(element, draft)
    }, [])
  const titleMount = restore(titleRef, (element, draft) => { element.textContent = draft.title })
  const descriptionMount = restore(descriptionRef, (element, draft) => { element.textContent = draft.description })
  // The user's own blocks, read back from this same editor before it closed.
  const bodyMount = restore(bodyRef, (element, draft) => {
    element.innerHTML = draft.body
    // A cleared body still needs the starter block that shortcuts and the slash menu act on.
    if (!element.textContent && !element.querySelector("p, h1, h2, ul, pre, hr")) element.innerHTML = "<p></p>"
  })

  const save = async () => {
    const title = titleRef.current?.textContent?.trim() ?? ""
    if (!title || !skillNameFromTitle(title)) {
      setError("Give the skill a title first.")
      titleRef.current?.focus()
      return
    }
    setSaving(true)
    setError("")
    try {
      const result = await api.createSkill({
        title,
        description: descriptionRef.current?.textContent?.trim() ?? "",
        markdown: bodyRef.current ? toMarkdown(bodyRef.current) : "",
      })
      onSaved(result.skill?.name ?? skillNameFromTitle(title), result.pending)
    } catch (err) {
      setError(errorMessage(err))
      setSaving(false)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault()
      if (!saving) void save()
    }
  }

  const applyBlock = (index: number) => {
    if (!menu) return
    setMenu(null)
    const tag = blocks[index].tag
    if (tag === "p") {
      menu.block.textContent = ""
      placeCaret(menu.block)
    } else {
      transformBlock(menu.block, tag)
    }
  }

  const onBodyKeyDown = (event: React.KeyboardEvent) => {
    if (menu) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const step = event.key === "ArrowDown" ? 1 : -1
        setMenu({ ...menu, index: (menu.index + step + blocks.length) % blocks.length })
      } else if (event.key === "Enter") {
        event.preventDefault()
        applyBlock(menu.index)
      }
      return
    }
    if (event.key !== " ") return
    const block = currentBlock(bodyRef.current)
    if (!block) return
    const shortcut = { "#": "h1", "##": "h2", "-": "li", "*": "li", "---": "hr" }[block.textContent ?? ""]
    if (!shortcut) return
    event.preventDefault()
    transformBlock(block, shortcut)
  }

  const onBodyKeyUp = (event: React.KeyboardEvent) => {
    const block = currentBlock(bodyRef.current)
    if (!menu && event.key === "/" && block?.textContent === "/") setMenu({ block, index: 0 })
    else if (menu && (block !== menu.block || !block?.textContent?.startsWith("/"))) setMenu(null)
  }

  return <ManagementDialog open onOpenChange={next => { if (!next) onCancel() }} wide
    title="Add skill" description="Write it like a doc. Type / for blocks."
    onOpenAutoFocus={event => {
      event.preventDefault()
      const title = titleRef.current
      title?.focus()
      // Typing continues after a restored title instead of in front of it.
      const selection = window.getSelection()
      if (title?.textContent && selection) {
        selection.selectAllChildren(title)
        selection.collapseToEnd()
      }
    }}
    onEscapeKeyDown={event => { if (menu) { event.preventDefault(); setMenu(null) } }}
    footer={<>
      <small className="skill-composer-footnote">{name ? <>Saves as <code>{name}</code></> : "Saved to your account"}</small>
      {hubUrl && <Button asChild variant="ghost" size="sm">
        <a href={hubUrl} target="_blank" rel="noreferrer">Skills Hub <ExternalLink /></a>
      </Button>}
      <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      <Button onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
    </>}>
    <section className="skill-composer" onKeyDown={onKeyDown}>
      {importModes && onImport && <div className="management-filters">
        <button type="button" aria-pressed>Write</button>
        {importModes.map(mode => <button type="button" key={mode} aria-pressed={false} disabled={saving} onClick={() => onImport(mode, {
          title: titleRef.current?.textContent ?? "", description: descriptionRef.current?.textContent ?? "",
          body: bodyRef.current?.innerHTML ?? "",
        })}>{mode}</button>)}
      </div>}
      <div ref={pageRef} className="skill-composer-page">
        <div ref={titleMount} className="skill-composer-title" contentEditable suppressContentEditableWarning
          role="textbox" aria-label="Skill title" data-placeholder="Untitled skill"
          onInput={event => setName(skillNameFromTitle(event.currentTarget.textContent ?? ""))} />
        <div ref={descriptionMount} className="skill-composer-description" contentEditable suppressContentEditableWarning
          role="textbox" aria-label="Skill description" data-placeholder="Add a one-line description…" />
        <div ref={bodyMount} className="skill-composer-body" contentEditable suppressContentEditableWarning
          role="textbox" aria-label="Skill instructions" aria-multiline="true"
          data-placeholder="Write the instructions… Type / for blocks, # for a heading, - for a list"
          onKeyDown={onBodyKeyDown} onKeyUp={onBodyKeyUp}><p /></div>
        {menu && <div className="skill-composer-menu" role="menu" style={menuPosition(pageRef.current, menu.block)}>
          {blocks.map((item, index) => <button key={item.tag} type="button" role="menuitem"
            className={index === menu.index ? "active" : undefined}
            onMouseDown={event => { event.preventDefault(); applyBlock(index) }}>
            <span aria-hidden>{item.hint}</span>{item.label}
          </button>)}
        </div>}
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </section>
  </ManagementDialog>
}

function menuPosition(page: HTMLElement | null, block: Element): React.CSSProperties {
  if (!page) return {}
  const origin = page.getBoundingClientRect()
  const anchor = block.getBoundingClientRect()
  return { top: anchor.bottom - origin.top + 6, left: anchor.left - origin.left }
}

function currentBlock(body: HTMLElement | null) {
  const selection = window.getSelection()
  if (!body || !selection?.rangeCount) return null
  let node: Node | null = selection.anchorNode
  while (node && node !== body && node.parentNode !== body && (node as Element).tagName !== "LI") node = node.parentNode
  return node && node !== body && node.nodeType === Node.ELEMENT_NODE ? node as Element : null
}

function transformBlock(block: Element, tag: string) {
  if (tag === "hr") {
    const rule = document.createElement("hr")
    const next = document.createElement("p")
    block.replaceWith(rule)
    rule.after(next)
    placeCaret(next)
    return
  }
  let target: Element
  if (tag === "li") {
    const list = document.createElement("ul")
    target = list.appendChild(document.createElement("li"))
    block.replaceWith(list)
  } else {
    target = document.createElement(tag)
    block.replaceWith(target)
  }
  target.innerHTML = "<br>"
  placeCaret(target)
}

function placeCaret(element: Element) {
  const range = document.createRange()
  range.selectNodeContents(element)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  ;(element as HTMLElement).focus()
}

// Serialize the edited blocks back to the markdown stored inside SKILL.md.
function toMarkdown(root: HTMLElement): string {
  const out: string[] = []
  for (const node of root.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.textContent?.trim()) out.push(node.textContent.trim())
      continue
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue
    const element = node as Element
    const tag = element.tagName.toLowerCase()
    if (tag === "h1") out.push("# " + inline(element))
    else if (tag === "h2") out.push("## " + inline(element))
    else if (tag === "ul") out.push([...element.children].map(item => "- " + inline(item)).join("\n"))
    else if (tag === "hr") out.push("---")
    else if (tag === "pre") out.push("```\n" + (element.textContent ?? "").replace(/\n$/, "") + "\n```")
    else out.push(inline(element))
  }
  return out.filter(Boolean).join("\n\n")
}

function inline(node: Node): string {
  let text = ""
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent ?? ""
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const tag = (child as Element).tagName.toLowerCase()
    if (tag === "b" || tag === "strong") text += `**${inline(child)}**`
    else if (tag === "i" || tag === "em") text += `*${inline(child)}*`
    else if (tag === "code") text += `\`${inline(child)}\``
    else if (tag !== "br") text += inline(child)
  }
  return text.trim()
}
