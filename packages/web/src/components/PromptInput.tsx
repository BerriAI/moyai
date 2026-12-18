import React from "react"
import { Popover } from "radix-ui"
import { BookOpen, CornerDownLeft, Target } from "lucide-react"
import {
  $createTextNode, $getRoot, $getSelection, $isRangeSelection, $isTextNode,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, HISTORY_PUSH_TAG, KEY_DOWN_COMMAND,
} from "lexical"
import { LexicalComposer } from "@lexical/react/LexicalComposer"
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext"
import { ContentEditable } from "@lexical/react/LexicalContentEditable"
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin"
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin"
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary"
import { SkillRefSchema, type GatewayMcpServer, type MentionRef, type SkillRef } from "@moyai/shared"
import { api } from "../v2-api"
import { matchSlashCommands } from "./composerState"
import { ConnectorIcon, type MessageDraft } from "./Mention"
import { $readDraft, MentionNode } from "./MentionNode"
import { useSkillCatalog } from "./useSkillCatalog"

function $trigger() {
  const selection = $getSelection()
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return
  const node = selection.anchor.getNode()
  if (!$isTextNode(node)) return
  const end = selection.anchor.offset
  const value = node.getTextContent()
  const match = /(?:^|\s)([/@])([\w.-]*)$/.exec(value.slice(0, end))
  if (match) return { symbol: match[1], query: match[2], start: end - match[2].length - 1, end, node }
}

function $insertCommand(text: string, trigger?: ReturnType<typeof $trigger>) {
  if (trigger) trigger.node.select(trigger.start, trigger.end)
  const selection = $getSelection()
  const range = $isRangeSelection(selection) ? selection : $getRoot().selectEnd()
  range.insertText(text)
}

function $insert(item: MentionRef, trigger?: ReturnType<typeof $trigger>) {
  if (trigger) trigger.node.select(trigger.start, trigger.end)
  const selection = $getSelection()
  const range = $isRangeSelection(selection) ? selection : $getRoot().selectEnd()
  const prefix = !trigger && /\S$/.test(range.anchor.getNode().getTextContent().slice(0, range.anchor.offset))
  const after = trigger?.node.getTextContent().slice(trigger.end)
  const suffix = after && /^[\s,.;!?)\]]/.test(after) ? [] : [$createTextNode(" ")]
  range.insertNodes([...(prefix ? [$createTextNode(" ")] : []), new MentionNode(item), ...suffix])
}

function useConnectors(open: boolean) {
  const [servers, setServers] = React.useState<GatewayMcpServer[]>()
  const [error, setError] = React.useState(false)
  React.useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    setServers(undefined)
    setError(false)
    void api.listGatewayMcps(signal)
      .then(({ mcps }) => { if (!signal.aborted) setServers(mcps) })
      .catch(() => { if (!signal.aborted) setError(true) })
    return () => controller.abort()
  }, [open])
  return { servers, error }
}

export interface PromptEditor {
  insertTrigger: (symbol: "/" | "@") => void
}

interface PromptInputProps {
  ref?: React.Ref<PromptEditor>
  placement: "top" | "bottom"
  value: string
  onChange: (draft: MessageDraft) => void
  onSend: () => void
  pendingSkill?: SkillRef
  onInserted: () => void
  label: string
  placeholder: string
  lastSent?: string
}

export default function PromptInput(props: PromptInputProps) {
  return <LexicalComposer initialConfig={{
    editorState: props.value ? () => { $getRoot().selectEnd().insertRawText(props.value) } : undefined,
    namespace: "moyai-message", nodes: [MentionNode], onError: error => { throw error },
  }}>
    <HistoryPlugin />
    <Editor {...props} />
  </LexicalComposer>
}

function Editor({ ref, placement, value, onChange, onSend, pendingSkill, onInserted, label, placeholder, lastSent }: PromptInputProps) {
  const [editor] = useLexicalComposerContext()
  const [shortcut, setShortcut] = React.useState<"/" | "@">()
  React.useImperativeHandle(ref, () => ({
    insertTrigger(symbol) {
      editor.focus(() => {
        setActive(0)
        setMatch(undefined)
        setShortcut(symbol)
      })
    },
  }), [editor])
  const [match, setMatch] = React.useState<ReturnType<typeof $trigger>>()
  const [focused, setFocused] = React.useState(false)
  const [active, setActive] = React.useState(0)
  const id = React.useId()
  const open = Boolean(focused && (shortcut || match))
  const slash = (shortcut ?? match?.symbol) === "/"
  const { page } = useSkillCatalog(open && slash ? match?.query ?? "" : undefined)
  const connectors = useConnectors(open && !slash)
  const query = match?.query.toLowerCase() ?? ""
  const commands = open && slash ? matchSlashCommands(query) : []
  const items = slash ? page?.skills.filter(s => s.portable && s.name.toLowerCase().includes(query))
    : connectors.servers?.filter(s => s.name.toLowerCase().includes(query))
  const error = slash ? page?.error : connectors.error
  const title = slash ? "Skills" : "Connectors"
  const more = slash ? page?.more : undefined
  const count = commands.length + (items?.length ?? 0) + Number(Boolean(more))
  const index = Math.min(active, count - 1)

  React.useLayoutEffect(() => editor.registerUpdateListener(({ editorState, dirtyLeaves, dirtyElements }) => {
    editorState.read(() => {
      if (dirtyLeaves.size || dirtyElements.size) {
        setShortcut(undefined)
        onChange($readDraft())
        setActive(0)
        setMatch($trigger())
      } else {
        setMatch(undefined)
      }
    })
  }), [editor, onChange])

  React.useLayoutEffect(() => {
    if (value || !editor.getEditorState().read(() => $getRoot().getTextContent())) return
    editor.update(() => { $getRoot().clear() }, { discrete: true })
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
  }, [editor, value])

  React.useLayoutEffect(() => {
    if (!pendingSkill) return
    editor.update(() => $insert({ kind: "skill", skill: pendingSkill }), { tag: HISTORY_PUSH_TAG, discrete: true })
    onInserted()
    editor.focus()
  }, [editor, pendingSkill, onInserted])

  React.useEffect(() => {
    if (open && index >= 0) document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: "nearest" })
  }, [open, id, index])

  function choose(position: number) {
    const command = commands[position]
    if (command) {
      editor.update(() => $insertCommand(command.insert, match), { tag: HISTORY_PUSH_TAG })
      closeMenu()
      editor.focus()
      return
    }
    const item = items?.[position - commands.length]
    if (!item) return more?.()
    const ref: MentionRef = "portable" in item
      ? { kind: "skill", skill: SkillRefSchema.parse(item) }
      : { kind: "connector", name: item.name }
    editor.update(() => $insert(ref, match), { tag: HISTORY_PUSH_TAG })
    closeMenu()
    editor.focus()
  }

  function closeMenu() {
    setShortcut(undefined)
    setMatch(undefined)
  }

  React.useLayoutEffect(() => editor.registerCommand(KEY_DOWN_COMMAND, event => {
    if (event.isComposing || editor.isComposing() || event.shiftKey) return false
    if (open) {
      if (event.key === "Escape") { event.preventDefault(); closeMenu(); return true }
      // Clicking a shortcut does not edit the draft. Typing starts the same query as / or @.
      if (shortcut && !event.ctrlKey && !event.metaKey && !event.altKey && /^[\w.-]$/.test(event.key)) {
        event.preventDefault()
        const selection = $getSelection()
        const range = $isRangeSelection(selection) ? selection : $getRoot().selectEnd()
        const before = range.anchor.getNode().getTextContent().slice(0, range.anchor.offset)
        range.insertText((/\S$/.test(before) ? " " : "") + shortcut + event.key)
        return true
      }
      if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault()
        setActive((index + (event.key === "ArrowDown" ? 1 : -1) + count) % count)
        return true
      }
      if ((event.key === "Enter" || event.key === "Tab") && count > 0) {
        event.preventDefault()
        choose(index)
        return true
      }
    }
    // An empty composer recalls the last sent message, like a terminal.
    if (event.key === "ArrowUp" && !open && lastSent && !event.ctrlKey && !event.metaKey && !event.altKey
      && !$getRoot().getTextContent()) {
      event.preventDefault()
      $getRoot().selectEnd().insertRawText(lastSent)
      return true
    }
    if (event.key !== "Enter") return false
    event.preventDefault()
    if (!open || error || (items && !page?.loading)) onSend()
    return true
  }, COMMAND_PRIORITY_HIGH))

  return <Popover.Root open={open} onOpenChange={next => { if (!next) closeMenu() }}>
    <Popover.Anchor className="prompt-anchor" aria-hidden />
    <div className="editor-input">
        <PlainTextPlugin ErrorBoundary={LexicalErrorBoundary} contentEditable={
          <ContentEditable className="skill-editor" aria-label={label} aria-multiline="true"
            aria-autocomplete="list" aria-controls={open ? id : undefined}
            aria-activedescendant={open && index >= 0 ? `${id}-${index}` : undefined}
            onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); closeMenu() }} />
        } placeholder={<span className="skill-editor-placeholder" aria-hidden>{placeholder}</span>} />
    </div>
    <Popover.Portal>
      <Popover.Content className="menu prompt-menu" aria-label={title} side={placement} align="start" sideOffset={8} collisionPadding={12}
        onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
        onMouseDown={e => e.preventDefault()}>
        <div role="listbox" aria-label={title} id={id}>
          {commands.map((command, i) => (
            <button type="button" role="option" tabIndex={-1} aria-selected={i === index} id={`${id}-${i}`}
              key={command.name} onMouseMove={() => setActive(i)} onClick={() => choose(i)}>
              <Target size={16} aria-hidden />
              <span><strong>/{command.name}</strong><small>{command.description}</small></span>
              {i === index && <CornerDownLeft size={14} aria-hidden />}
            </button>
          ))}
          {items?.map((item, position) => {
            const i = position + commands.length
            return <button type="button" role="option" tabIndex={-1} aria-selected={i === index} id={`${id}-${i}`}
              key={item.id} onMouseMove={() => setActive(i)} onClick={() => choose(i)}>
              {slash ? <BookOpen size={16} aria-hidden /> : <ConnectorIcon name={item.name} />}
              <span><strong>{item.name}</strong>{item.description && <small>{item.description}</small>}</span>
              {i === index && <CornerDownLeft size={14} aria-hidden />}
            </button>
          })}
          {more && <button type="button" role="option" tabIndex={-1} aria-selected={index === count - 1}
            id={`${id}-${count - 1}`} onMouseMove={() => setActive(count - 1)} onClick={more}>Load more</button>}
        </div>
        {error ? <p role="alert">Couldn’t load {title.toLowerCase()}. Press Esc to dismiss.</p>
          : !items || (slash && page?.loading) ? <p role="status">Loading…</p>
          : !count && <p role="status">No matching {title.toLowerCase()}.</p>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
