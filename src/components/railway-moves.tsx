"use client";

import { useState } from "react";
import type { RailwayMoveCandidate } from "@/lib/railway-relocations";
import { OutLink } from "./ui";

export function RailwayMoves({ projectId, moves, request, onRefresh }: {
  projectId: string;
  moves: RailwayMoveCandidate[];
  request: (path: string, method: string, payload: unknown) => Promise<unknown>;
  onRefresh: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!moves.length) return null;

  async function confirm(candidate: RailwayMoveCandidate) {
    setBusy(true);
    setError("");
    try {
      const { moveId, remoteProjectId, serviceId, environmentId } = candidate;
      await request("railway/service-moves", "POST", { projectId, moveId, remoteProjectId, serviceId, environmentId });
      await onRefresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Le rattachement Railway a échoué.");
    } finally { setBusy(false); }
  }

  return <section className="panel project-section">
    <strong>Déplacements Railway à confirmer</strong>
    <div className="project-hosting-list">
      {moves.map(item => <section className="project-hosting-item" key={[item.moveId, item.remoteProjectId, item.serviceId, item.environmentId].join(":")}>
        <p>{item.formerName} → <strong>{item.serviceName}</strong> · {item.projectName}</p>
        <p>{item.matchedDomain ? "Domaine conservé" : item.url ? "Nouvelle adresse · source identique" : "Bloc privé · source identique"}</p>
        {item.url && <OutLink href={item.url}>{new URL(item.url).host}</OutLink>}
        <button type="button" className="button secondary" disabled={busy} onClick={() => void confirm(item)}>Confirmer le rattachement de ce bloc</button>
      </section>)}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
