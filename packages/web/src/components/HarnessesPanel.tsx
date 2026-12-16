import React from "react"
import type { HarnessEntry, HarnessFlavor, SetupScriptsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, type EditableHarness } from "../v2-api"

export function HarnessesPanel({ onHarnessesChanged }: { onHarnessesChanged?: (items: HarnessEntry[]) => void }) {
  const [harnesses, setHarnesses] = React.useState<EditableHarness[]>([])
  const [setup, setSetup] = React.useState<SetupScriptsView | null>(null)
  const [orgScript, setOrgScript] = React.useState("")
  const [personalScript, setPersonalScript] = React.useState("")
  const [status, setStatus] = React.useState("")
  const [error, setError] = React.useState("")

  const [name, setName] = React.useState("")
  const [flavor, setFlavor] = React.useState<HarnessFlavor>("custom")
  const [command, setCommand] = React.useState("")
  const [argsText, setArgsText] = React.useState("")
  const [installScript, setInstallScript] = React.useState("")
  const [scope, setScope] = React.useState<"personal" | "organization">("personal")
  const [disableNativeSubagents, setDisableNativeSubagents] = React.useState(true)

  const load = React.useCallback(async () => {
    try {
      const [hRes, sRes] = await Promise.all([api.harnesses(), api.getSetupScripts()])
      setHarnesses(hRes.harnesses)
      onHarnessesChanged?.(hRes.harnesses)
      setSetup(sRes.setup)
      setOrgScript(sRes.setup.organization)
      setPersonalScript(sRes.setup.personal)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load harness settings.")
    }
  }, [onHarnessesChanged])

  React.useEffect(() => {
    void load()
  }, [load])

  const createHarness = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")
    setStatus("")
    try {
      await api.createHarness({
        name,
        flavor,
        command,
        args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
        installScript,
        scope,
        disableNativeSubagents,
      })
      setName("")
      setCommand("")
      setArgsText("")
      setInstallScript("")
      setStatus("Saved harness profile.")
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save harness profile.")
    }
  }

  const saveSetupScripts = async () => {
    setError("")
    setStatus("")
    try {
      const payload: { organization?: string; personal?: string } = { personal: personalScript }
      if (setup?.canEditOrganization) payload.organization = orgScript
      const res = await api.saveSetupScripts(payload)
      setSetup(res.setup)
      setStatus("Saved setup scripts. New and restarted sessions will run them automatically.")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save setup scripts.")
    }
  }

  const insertAddons = (target: "personal" | "organization") => {
    if (!setup?.snippet) return
    const current = target === "organization" ? orgScript : personalScript
    if (current.includes(setup.snippet.trim())) return
    const next = current.trim() ? `${current.trim()}\n\n${setup.snippet}\n` : `${setup.snippet}\n`
    if (target === "organization") setOrgScript(next)
    else setPersonalScript(next)
  }

  return (
    <div className="panel-shell" style={{ padding: "24px", maxWidth: "920px", margin: "0 auto", display: "grid", gap: "24px" }}>
      <header>
        <h1 style={{ fontSize: "1.4rem", fontWeight: 600 }}>Harnesses &amp; Setup Scripts</h1>
        <p className="muted">
          Configure ACP harness profiles and pluggable VM setup scripts (memory, skills, watchers, Slack add-ons).
        </p>
      </header>

      {error && <div className="action-toast" role="alert">{error}</div>}
      {status && <div className="muted" role="status">{status}</div>}

      <section style={{ display: "grid", gap: "12px" }}>
        <h2 style={{ fontSize: "1.1rem", fontWeight: 600 }}>ACP Harness Profiles</h2>
        <div style={{ display: "grid", gap: "8px" }}>
          {harnesses.map((h) => (
            <div key={h.id} style={{ border: "1px solid var(--border)", borderRadius: "8px", padding: "12px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
              <div>
                <div style={{ fontWeight: 600 }}>
                  {h.name} <span className="muted" style={{ fontWeight: 400 }}>({h.scope} · {h.flavor} · {h.command})</span>
                </div>
                {h.description && <div className="muted" style={{ fontSize: "0.85rem" }}>{h.description}</div>}
              </div>
              {h.editable && (
                <Button variant="ghost" onClick={async () => { await api.deleteHarness(h.id); await load() }}>
                  Delete
                </Button>
              )}
            </div>
          ))}
        </div>

        <form onSubmit={createHarness} style={{ border: "1px solid var(--border)", borderRadius: "8px", padding: "16px", display: "grid", gap: "10px" }}>
          <h3 style={{ fontWeight: 600 }}>Add Custom ACP Harness Profile</h3>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
            <Input placeholder="Profile name" value={name} onChange={(e) => setName(e.target.value)} required />
            <Input placeholder="ACP command (e.g. claude-code-acp)" value={command} onChange={(e) => setCommand(e.target.value)} required />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "8px" }}>
            <select value={flavor} onChange={(e) => setFlavor(e.target.value as HarnessFlavor)} style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--border)", background: "transparent" }}>
              <option value="claude">Claude</option>
              <option value="codex">Codex</option>
              <option value="opencode">OpenCode</option>
              <option value="hermes">Hermes</option>
              <option value="custom">Custom</option>
            </select>
            <select value={scope} onChange={(e) => setScope(e.target.value as "personal" | "organization")} style={{ padding: "8px", borderRadius: "6px", border: "1px solid var(--border)", background: "transparent" }}>
              <option value="personal">Personal</option>
              {setup?.canEditOrganization && <option value="organization">Organization</option>}
            </select>
            <Input placeholder="Args (space separated)" value={argsText} onChange={(e) => setArgsText(e.target.value)} />
          </div>
          <textarea
            placeholder="Optional install script (runs once per workspace with bash -Eeo pipefail)"
            value={installScript}
            onChange={(e) => setInstallScript(e.target.value)}
            rows={4}
            style={{ width: "100%", fontFamily: "monospace", padding: "8px", borderRadius: "6px", border: "1px solid var(--border)", background: "transparent" }}
          />
          <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.9rem" }}>
            <input type="checkbox" checked={disableNativeSubagents} onChange={(e) => setDisableNativeSubagents(e.target.checked)} />
            Disable native harness sub-agents (force isolated Moyai child sessions)
          </label>
          <div>
            <Button type="submit">Save harness profile</Button>
          </div>
        </form>
      </section>

      <section style={{ display: "grid", gap: "12px" }}>
        <h2 style={{ fontSize: "1.1rem", fontWeight: 600 }}>Session Setup Scripts</h2>
        <p className="muted" style={{ fontSize: "0.9rem" }}>
          Runs in every session after harness install using <code>~/.moyai/instructions.d</code>, <code>~/.moyai/skills</code>, and <code>~/.moyai/bin</code>.
        </p>

        {setup?.canEditOrganization && (
          <div style={{ display: "grid", gap: "6px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>Organization setup script</strong>
              <Button variant="ghost" type="button" onClick={() => insertAddons("organization")}>Insert add-ons</Button>
            </div>
            <textarea
              value={orgScript}
              onChange={(e) => setOrgScript(e.target.value)}
              rows={5}
              style={{ width: "100%", fontFamily: "monospace", padding: "8px", borderRadius: "6px", border: "1px solid var(--border)", background: "transparent" }}
            />
          </div>
        )}

        <div style={{ display: "grid", gap: "6px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>Personal setup script</strong>
            <Button variant="ghost" type="button" onClick={() => insertAddons("personal")}>Insert add-ons</Button>
          </div>
          <textarea
            value={personalScript}
            onChange={(e) => setPersonalScript(e.target.value)}
            rows={5}
            disabled={setup?.personalEnabled === false}
            style={{ width: "100%", fontFamily: "monospace", padding: "8px", borderRadius: "6px", border: "1px solid var(--border)", background: "transparent" }}
          />
        </div>

        <div>
          <Button type="button" onClick={saveSetupScripts}>Save setup scripts</Button>
        </div>
      </section>
    </div>
  )
}
