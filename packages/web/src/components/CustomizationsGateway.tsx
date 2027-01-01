import React from "react"
import { ArrowUpRight, Plug } from "lucide-react"
import { Link } from "react-router"
import type { GatewaySettingsView } from "@moyai/shared"
import { api } from "../v2-api"
import liteLLMBlue from "../assets/litellm-logo-blue.png"
import liteLLMWhite from "../assets/litellm-logo-white.png"
import { GatewaySettingsForm } from "./GatewaySettingsForm"
import { EmptyState, ErrorNotice, useLoad } from "./ManagementUI"

/** What Customizations knows about the AI Gateway that serves its pages. */
export interface CustomizationsGateway {
  connected: boolean
  /** Where models and presets are chosen. */
  modelsUrl: string
  /** Gateway settings, for people who can manage the gateway. */
  settingsUrl?: string
  /** The connect form, for people who can connect a gateway from this page. */
  connect?: React.ReactNode
}

function LiteLLMMark() {
  return <>
    <img className="moyai-brand-mark-dark" src={liteLLMWhite} alt="LiteLLM" />
    <img className="moyai-brand-mark-light" src={liteLLMBlue} alt="LiteLLM" />
  </>
}

/** Pinned to the foot of the Customizations navigation: says whether a gateway is connected. */
export function GatewayStatus({ gateway }: { gateway: CustomizationsGateway }) {
  const status = gateway.connected ? "Connected" : "Not connected"
  const body = <>
    <span className="customizations-gateway-title"><LiteLLMMark />AI Gateway</span>
    <small data-connected={gateway.connected}>{status}</small>
    {gateway.settingsUrl && (gateway.connected ? <ArrowUpRight size={14} aria-hidden /> : <span className="customizations-gateway-action">Connect</span>)}
  </>
  return gateway.settingsUrl
    ? <Link className="customizations-gateway" to={gateway.settingsUrl}
        aria-label={gateway.connected ? "AI Gateway connected. Open gateway settings" : "AI Gateway not connected. Connect a gateway"}>{body}</Link>
    : <div className="customizations-gateway">{body}</div>
}

/** Sits above a Customizations page: names the gateway as its source and points to what lives in Settings. */
export function GatewaySource({ gateway }: { gateway: CustomizationsGateway }) {
  return <div className="customizations-source" role="note">
    <LiteLLMMark />
    <span>Served by your AI Gateway</span>
    <span className="customizations-source-links">
      <Link to={gateway.modelsUrl}>Models and presets<ArrowUpRight size={13} aria-hidden /></Link>
      {gateway.settingsUrl && <Link to={gateway.settingsUrl}>AI Gateway settings<ArrowUpRight size={13} aria-hidden /></Link>}
    </span>
  </div>
}

/** Replaces a gateway-served page while no gateway is connected. */
export function GatewayMissing({ gateway }: { gateway: CustomizationsGateway }) {
  return gateway.connect ?? <EmptyState icon={Plug} title="No AI Gateway connected"
    description="Knowledge, skills, MCPs and models come from a LiteLLM Gateway. Ask an admin to connect one." />
}

/** The Settings gateway form, offered in place so an admin can connect without leaving Customizations. */
export function GatewayConnect({ signedInWithSso, onSave }: {
  signedInWithSso: boolean
  onSave: (settings: GatewaySettingsView) => void
}) {
  const { data: settings, setData, error } = useLoad<GatewaySettingsView>(api.gatewaySettings)
  const [saved, setSaved] = React.useState(false)
  return <section className="customizations-connect" aria-labelledby="customizations-connect-title">
    <header>
      <LiteLLMMark />
      <h2 id="customizations-connect-title">Connect your AI Gateway</h2>
      <p>Knowledge, skills, MCPs and models in Moyai come from your LiteLLM Gateway. Connect one and they load here.</p>
    </header>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {settings && <GatewaySettingsForm key={settings.updatedAt ?? "new"} settings={settings} signedInWithSso={signedInWithSso}
      saved={saved} onEdit={() => setSaved(false)} onSave={next => { setData(next); setSaved(true); onSave(next) }} />}
  </section>
}
