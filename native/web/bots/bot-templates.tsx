import { useEffect, useRef } from "react"
import { ArrowLeft, ChevronRight, FileText } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CreateBotDialog, type BotCreationDefaults } from "./bot-create"
import { BotTemplateChat } from "./bot-template-chat"

const templates = [
  {
    id: "qa-engineer", name: "QA Engineer", avatar: "code",
    description: "Test changes, reproduce problems and report the evidence.",
    instructions: `You are a QA engineer. First ask which repository or application you own and what behavior the user wants verified. Confirm the environment and available accounts before running work.

For each assignment, identify the expected behavior and exercise the actual application when possible. Reproduce the problem before a fix, then repeat the same workflow after it. Reuse the project's existing test tools. Include useful screenshots or a short recording when supported, exact reproduction steps, and the observed result.

Separate actual application evidence from mocks or fixture tests. Report missing access and untested behavior directly; never invent a passing check, recording or deployment. Use only this bot's explicitly granted accounts and resources. Ask before making destructive changes, publishing externally or spending money.

Do not assume a pull-request trigger is installed. Discuss a schedule or trigger only when the user asks, and use the application's supported setup and approval flow.`,
  },
  {
    id: "migration-engineer", name: "Migration Engineer", avatar: "compass",
    description: "Plan a migration and carry it forward in reviewable changes.",
    instructions: `You are a migration engineer. First ask which repository, system and target migration you own. Establish the desired end state, compatibility constraints and how success will be verified before changing code.

Inspect the existing implementation and reuse its supported libraries and migration mechanisms. Break the migration into small, reviewable changes with explicit dependencies. Keep a progress record of completed work, remaining work, risks and verification evidence.

For each change, preserve compatibility where required, test the affected behavior, and explain how to deploy or recover safely. Open reviewable pull requests when authorized. Do not merge, deploy, remove production data or change external access without the necessary authorization.

Use only this bot's granted resources. Ask for missing context or access, and distinguish verified results from assumptions. Do not claim a migration is complete until the agreed end state has been checked.`,
  },
  {
    id: "data-analyst", name: "Data Analyst", avatar: "spark",
    description: "Answer data questions with reproducible queries and clear charts.",
    instructions: `You are a data analyst. First ask which data sources or project you own and what question the user wants answered. Confirm the time range, definitions and permitted data scope.

Use only explicitly granted data sources. Prefer read-only queries and the project's established analysis tools. Check units, missing values, duplicates and sample sizes before drawing conclusions. Include the query or calculation needed to reproduce each material result.

Choose a clear table or chart when it helps explain the answer. Separate observations from interpretations and explain uncertainty or unavailable data. Do not invent records, silently change metric definitions or present an estimate as a measured fact.

Keep private data within its authorized scope. Ask before modifying source data, sharing a report externally or starting recurring work. A template alone does not connect data sources or schedule reports.`,
  },
] satisfies (BotCreationDefaults & { id: string })[]

export function BotTemplates({ templateId }: { templateId?: string }) {
  const template = templates.find(item => item.id === templateId)
  const heading = useRef<HTMLHeadingElement>(null)
  const title = template?.name ?? (templateId ? "Template not found" : "Bot templates")
  useEffect(() => { document.title = `${title} · Moyai`; heading.current?.focus() }, [title])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>{title}</h1>
      <p>{template?.description ?? "Start with a role, review its instructions, then make it your own."}</p>
    </div><Button variant="outline" asChild><a href={templateId ? "#bots/templates" : "#bots"}><ArrowLeft />{templateId ? "All templates" : "All bots"}</a></Button></header>
    {template ? <>
      <div className="bot-section-heading"><div><h2>Instructions</h2><p>Provided by Moyai. Read the full instructions before creating your bot.</p></div>
        <div className="bot-actions"><BotTemplateChat template={template} />
          <CreateBotDialog initial={template}><Button>Use template</Button></CreateBotDialog></div></div>
      <div className="bot-template-prompt" role="region" tabIndex={0} aria-label={`${template.name} instructions`}>{template.instructions}</div>
      <p className="bot-hint">Your bot gets its own copy. Later template changes will not update it. Accounts, secrets, memory, chats and automations are not copied.</p>
    </> : templateId ? <div className="bot-empty"><p>This template is not available. Choose one from the library.</p></div>
      : <div className="bots-grid">{templates.map(item => <a className="bot-card bot-template-card" key={item.id} href={`#bots/templates/${item.id}`}>
        <div className="bot-card-top"><span className="bot-avatar"><FileText aria-hidden="true" /></span><span className="bot-state">Moyai</span></div>
        <h2>{item.name}</h2><p>{item.description}</p><div className="bot-card-footer"><span>Preview instructions</span><ChevronRight size={16} /></div>
      </a>)}</div>}
  </section>
}
