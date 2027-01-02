import React from "react"
import { Popover } from "radix-ui"
import { BookOpen, CornerDownLeft, Target, UserRound } from "lucide-react"
import {
  $createTextNode, $getRoot, $getSelection, $isRangeSelection, $isTextNode, $setSelection,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, HISTORY_PUSH_TAG, KEY_DOWN_COMMAND,
} from "lexical"
import { LexicalComposer } from "@lexical/react/LexicalComposer"
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext"
import { ContentEditable } from "@lexical/react/LexicalContentEditable"
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin"
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin"
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary"
import { SkillRefSchema, type SkillRef, type WorkspacePerson } from "@moyai/shared"
import { api } from "../v2-api"
import { matchSlashCommands } from "./composerState"
import { ConnectorIcon, type DraftRef, type MessageDraft } from "./Mention"
import { $appendText, $readDraft, $selectDraft, $writeDraft, MentionNode } from "./MentionNode"
import { useMcpCatalog } from "./useMcpCatalog"
import { canSignInHere, connectorStartPath, useConnectorSignIn } from "./useConnectorSignIn"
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

function $insert(item: DraftRef, trigger?: ReturnType<typeof $trigger>) {
  if (trigger) trigger.node.select(trigger.start, trigger.end)
  const selection = $getSelection()
  const range = $isRangeSelection(selection) ? selection : $getRoot().selectEnd()
  const prefix = !trigger && /\S$/.test(range.anchor.getNode().getTextContent().slice(0, range.anchor.offset))
  const after = trigger?.node.getTextContent().slice(trigger.end)
  const suffix = after && /^[\s,.;!?)\]]/.test(after) ? [] : [$createTextNode(" ")]
  range.insertNodes([...(prefix ? [$createTextNode(" ")] : []), new MentionNode(item), ...suffix])
}

const noPeople: WorkspacePerson[] = []
const noTools: never[] = []

export interface PromptEditor {
  /** Takes focus. Given the caret or selection a plain box held, it carries on there, as $readDraft counts the text. */
  focus: (at?: { anchor: number; focus: number }) => void
  insertTrigger: (symbol: "/" | "@") => void
  /** Adds words after what is already written. The editor holds its own text once mounted, so they go in here. */
  append: (text: string) => void
}

interface PromptInputProps {
  botId?: string
  ref?: React.Ref<PromptEditor>
  placement: "top" | "bottom"
  value: MessageDraft
  onChange: (draft: MessageDraft) => void
  onSend: () => void
  pendingSkill?: SkillRef
  onInserted: () => void
  label: string
  placeholder: string
  lastSent?: string
  /** Whether @ also offers teammates to ask into this session. */
  people?: boolean
  /** Whether skills and connectors are offered. Without them @ offers only teammates and / opens nothing. */
  tools?: boolean
}

/** The teammates whose name or email holds `term`, from the directory. Undefined while they are being read. */
function usePeople(term: string | undefined) {
  const [found, setFound] = React.useState<{ term: string; people?: WorkspacePerson[]; failed?: true }>()
  React.useEffect(() => {
    if (term === undefined || term.length < 2) return
    let current = true
    const timer = window.setTimeout(() => {
      api.people(term).then(({ people }) => { if (current) setFound({ term, people }) }, () => { if (current) setFound({ term, failed: true }) })
    }, 150)
    return () => { current = false; window.clearTimeout(timer) }
  }, [term])
  return found?.term === term ? found : undefined
}

export default function PromptInput(props: PromptInputProps) {
  return <LexicalComposer initialConfig={{
    editorState: props.value.text ? () => {
      $writeDraft(props.value)
      $setSelection(null) // A restored draft must not take focus.
    } : undefined,
    namespace: "moyai-message", nodes: [MentionNode], onError: error => { throw error },
  }}>
    <HistoryPlugin />
    <Editor {...props} />
  </LexicalComposer>
}

function Editor({ ref, placement, value, onChange, onSend, pendingSkill, onInserted, label, placeholder, lastSent, botId, people = false, tools = true }: PromptInputProps) {
  const [editor] = useLexicalComposerContext()
  /** The draft's text as the editor last wrote it, or was last given it. */
  const written = React.useRef(value.text)
  const [shortcut, setShortcut] = React.useState<"/" | "@">()
  React.useImperativeHandle(ref, () => ({
    focus(at) {
      if (!at) return editor.focus()
      editor.update(() => $selectDraft(at.anchor, at.focus), { discrete: true })
      // The words may end in / or @, written before the editor was here. That opens its picker, as typing it here does.
      editor.focus(() => {
        setActive(0)
        setMatch(editor.getEditorState().read($trigger))
      })
    },
    insertTrigger(symbol) {
      editor.focus(() => {
        setActive(0)
        setMatch(undefined)
        setShortcut(symbol)
      })
    },
    append(text) {
      editor.update(() => $appendText(text), { tag: HISTORY_PUSH_TAG, discrete: true })
    },
  }), [editor])
  const [found, setMatch] = React.useState<ReturnType<typeof $trigger>>()
  const match = tools || found?.symbol === "@" ? found : undefined
  const [focused, setFocused] = React.useState(false)
  const [active, setActive] = React.useState(0)
  const id = React.useId()
  const open = Boolean(focused && (shortcut || match))
  const slash = (shortcut ?? match?.symbol) === "/"
  const { page } = useSkillCatalog(open && slash ? match?.query ?? "" : undefined)
  const connectors = useMcpCatalog(api.listGatewayMcps, botId, open && !slash && tools)
  const query = match?.query.toLowerCase() ?? ""
  const commands = open && slash ? matchSlashCommands(query) : []
  const items = !tools ? noTools : slash ? page?.skills.filter(s => s.portable && s.name.toLowerCase().includes(query))
    : connectors.data?.mcps.filter(s => s.name.toLowerCase().includes(query))
  const asking = open && !slash && people
  const directory = usePeople(asking ? query : undefined)
  const teammates = asking ? directory?.people ?? noPeople : noPeople
  const searching = asking && query.length >= 2 && !directory
  const error = !tools ? undefined : slash ? page?.error : connectors.error
  // Picking a connector that still needs this person's sign-in adds the mention and opens the sign-in beside the chat.
  const signIn = useConnectorSignIn((_serverId, waiting) => { if (waiting) editor.focus() })
  // The browser (or the desktop app) refused the window: offer the same sign-in as a link.
  const [blocked, setBlocked] = React.useState<{ id: string; name: string }>()
  // The hint belongs to the draft it was raised on: a sent or cleared draft takes it away.
  React.useEffect(() => { if (!value.text) setBlocked(undefined) }, [value.text])
  const title = slash ? "Skills" : !tools ? "People" : people ? "Connectors and people" : "Connectors"
  const more = slash ? page?.more : undefined
  const count = commands.length + (items?.length ?? 0) + teammates.length + Number(Boolean(more))
  const index = Math.min(active, count - 1)

  React.useLayoutEffect(() => editor.registerUpdateListener(({ editorState, dirtyLeaves, dirtyElements }) => {
    editorState.read(() => {
      if (dirtyLeaves.size || dirtyElements.size) {
        setShortcut(undefined)
        const draft = $readDraft()
        written.current = draft.text
        onChange(draft)
        setActive(0)
        setMatch($trigger())
      } else {
        setMatch(undefined)
      }
    })
  }), [editor, onChange])

  // The draft is also changed from outside the editor: emptied by a send, and filled again when that send fails. The
  // editor holds its own text, so a draft it did not write itself is written into it. This also runs when a hidden
  // page is shown again, so a change made meanwhile is not missed.
  React.useLayoutEffect(() => {
    if (value.text === written.current) return
    written.current = value.text
    const held = editor.getEditorState().read(() => $getRoot().getTextContent())
    if (!value.text) {
      if (!held) return
      editor.update(() => { $getRoot().clear() }, { discrete: true })
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
      return
    }
    editor.update(() => {
      const writing = editor.getRootElement() === document.activeElement
      $getRoot().clear()
      $writeDraft(value)
      // Words put back must not take focus from wherever the person has gone.
      if (!writing) $setSelection(null)
    }, { tag: HISTORY_PUSH_TAG, discrete: true })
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
    const person = teammates[position - commands.length - (items?.length ?? 0)]
    if (person) {
      editor.update(() => $insert({ kind: "person", ...person }, match), { tag: HISTORY_PUSH_TAG })
      closeMenu()
      editor.focus()
      return
    }
    if (!item) return more?.()
    const ref: DraftRef = "portable" in item
      ? { kind: "skill", skill: SkillRefSchema.parse(item) }
      : { kind: "connector", name: item.name }
    editor.update(() => $insert(ref, match), { tag: HISTORY_PUSH_TAG })
    closeMenu()
    // Any new pick replaces an earlier hint, whether or not this one needs a sign-in.
    setBlocked(undefined)
    if (!("portable" in item) && canSignInHere(item)) {
      if (signIn.start(item.id)) return
      setBlocked({ id: item.id, name: item.name })
    }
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
    // A name still being looked up is not sent to the agent as plain words, whatever else the menu failed to load.
    if (!open || (!searching && (error || (items && !page?.loading)))) onSend()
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
        {blocked && <p className="prompt-connect-blocked" role="status">
          {blocked.name} still needs your sign-in.{" "}
          <a href={connectorStartPath(blocked.id)} target="_blank" rel="noreferrer" onClick={() => setBlocked(undefined)}>Connect {blocked.name}</a>
        </p>}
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
              {!("portable" in item) && canSignInHere(item) ? <em className="prompt-menu-connect">Connect</em>
                : i === index && <CornerDownLeft size={14} aria-hidden />}
            </button>
          })}
          {teammates.map((person, position) => {
            const i = position + commands.length + (items?.length ?? 0)
            return <button type="button" role="option" tabIndex={-1} aria-selected={i === index} id={`${id}-${i}`}
              key={person.email} onMouseMove={() => setActive(i)} onClick={() => choose(i)}>
              <UserRound size={16} aria-hidden />
              <span><strong>{person.name}</strong>{person.email !== person.name && <small>{person.email}</small>}</span>
              {i === index && <CornerDownLeft size={14} aria-hidden />}
            </button>
          })}
          {more && <button type="button" role="option" tabIndex={-1} aria-selected={index === count - 1}
            id={`${id}-${count - 1}`} onMouseMove={() => setActive(count - 1)} onClick={more}>Load more</button>}
        </div>
        {searching ? <p role="status">Loading…</p>
          : error ? <p role="alert">Couldn’t load {slash ? "skills" : "connectors"}. Press Esc to dismiss.</p>
          : !items || (slash && page?.loading) ? <p role="status">Loading…</p>
          : directory?.failed ? <p role="alert">Couldn’t load people. Press Esc to dismiss.</p>
          : asking && query.length < 2 ? <p role="status">Type a teammate’s name to ask them into this session.</p>
          : !count && <p role="status">No matching {title.toLowerCase()}.</p>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}
