"use client";

import { DualText } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { ArrowRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Amount, CopyValue, formatDateTime, LoadError, PanelSkeleton, ReadAt, RefreshButton, SectionMessage, useConsoleData, useMainnetSigning,
} from "@/components/workspace/workspace-ui";
import type { MainnetWorkspaceData as MainnetData } from "@/lib/dual-workspace/console";
import { useWorkspaceAgreements } from "@/components/workspace/use-workspace-agreements";

function pickMainnet(payload: unknown): MainnetData | null {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as MainnetData;
  return data.network?.host === "api.dual.network" && data.balance && data.workspace && data.recentActions && data.objects && data.templates ? data : null;
}

export function MainnetWorkspace({ signingUrl, sandboxUrl }: { signingUrl: string | null; sandboxUrl: string | null }) {
  const mainnet = useMainnetSigning();
  const {state, refresh} = useConsoleData("mainnet", pickMainnet, "/api/workspace/networks/mainnet");
  const {state: agreements} = useWorkspaceAgreements();
  if (state.status === "loading") return <PanelSkeleton rows={4} />;
  if (state.status === "error") return <LoadError message={state.message} onRetry={refresh} />;
  const {data} = state;
  return <div className="space-y-4">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><h1 className="text-3xl font-extrabold tracking-tight">Mainnet workspace</h1>
      <p className="mt-2 text-sm text-(--secondary)">{data.workspace.name}<DualText> · Dual Mainnet</DualText></p></div>
      <RefreshButton busy={state.refreshing} onRefresh={refresh} />
    </header>
    <section aria-labelledby="mainnet-balance" className="panel space-y-4 p-6">
      <div><h2 id="mainnet-balance" className="font-bold">Mainnet balance</h2>
        {data.balance.state === "ok" ? <Amount size="lg" currency="DUAL" amount={data.balance.data} /> : <SectionMessage section={data.balance}/>}
      </div>
      <p className="text-sm text-(--secondary)"><DualText>Mainnet agreements use real Dual network fees. Sandbox credits stay in Sandbox.</DualText></p>
      <p><Link className="text-sm font-semibold text-(--accent-ink) underline" href="/workspace/costs">Estimate the cost of an agreement</Link></p>
      {mainnet && (
        <Button asChild variant="outline">
          <Link href="/workspace/funding">Top up Mainnet balance <ArrowRight aria-hidden="true" /></Link>
        </Button>
      )}
      {signingUrl && <Button asChild><a href={signingUrl}>Open Mainnet agreement inbox <ArrowRight aria-hidden="true" /></a></Button>}
      {sandboxUrl && <Link className="btn-quiet" href={sandboxUrl}>Return to Sandbox</Link>}
      <ReadAt at={data.readAt} />
    </section>
    {agreements.status === "ready" && agreements.items.some(item => item.status === "draft") && (
      <section className="panel space-y-3 p-6" aria-labelledby="draft-reviews">
        <h2 className="font-bold" id="draft-reviews">Review an agreement’s Mainnet fees</h2>
        <ul className="divide-y divide-border">{agreements.items.filter(item => item.status === "draft").map(item => (
          <li key={item.id}><Link className="flex items-center justify-between gap-3 py-3 text-sm font-semibold text-(--accent-ink)" href={`/workspace/mainnet/review/${item.id}`}>{item.title}<ArrowRight size={16}/></Link></li>
        ))}</ul>
      </section>
    )}
    <section aria-labelledby="mainnet-activity" className="panel space-y-3 p-6">
      <h2 className="font-bold" id="mainnet-activity">Recent Mainnet activity</h2>
      {data.recentActions.state !== "ok" ? <SectionMessage section={data.recentActions}/> : data.recentActions.data.length ?
      <ul className="divide-y divide-border">{data.recentActions.data.map(a=><li key={a.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-sm"><strong>{a.name}</strong><span>{a.status} · {formatDateTime(a.createdAt)}</span></li>)}</ul> :
      <p className="text-sm text-(--secondary)">No Mainnet actions recorded for this organization.</p>}
    </section>
    <details className="panel p-6"><summary className="cursor-pointer font-bold">Organization and network details</summary>
      <div className="mt-4 space-y-3 text-sm">
        <p>Organization · {data.workspace.name}</p><CopyValue value={data.workspace.organizationId} label="organization ID"/>
        <p>Network · {data.network.host}</p>
        {data.objects.state === "ok" ? <p>Objects returned · {data.objects.data.length}</p> : <SectionMessage section={data.objects}/>}
        {data.templates.state === "ok" ? <p>Templates returned · {data.templates.data.length}</p> : <SectionMessage section={data.templates}/>}
        <Link className="inline-flex items-center gap-2 font-semibold text-(--accent-ink)" href={data.consoleUrl} target="_blank" rel="noopener noreferrer"><DualText>Open organization in Dual Console </DualText><ExternalLink size={15} aria-hidden="true"/></Link>
      </div>
    </details>
  </div>;
}
