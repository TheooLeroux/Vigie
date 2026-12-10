"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { ConnectionAccess } from "@/lib/connection-types";
import { deploymentObservationLifetime, observationIsFresh } from "@/lib/observation-freshness";
import { formatDate } from "./ui";

export function useObservationTime(observedAt: string | null | undefined, lifetime: number) {
  const [time, setTime] = useState(Date.now);
  useEffect(() => {
    const now = Date.now();
    setTime(now);
    if (!observedAt || !observationIsFresh(observedAt, lifetime, now)) return;
    const expiresAt = Date.parse(observedAt) + lifetime;
    const timer = window.setTimeout(() => setTime(expiresAt), expiresAt - now);
    return () => window.clearTimeout(timer);
  }, [observedAt, lifetime]);
  return time;
}

export function ObservationDetails({ label, action }: { label: ReactNode; action?: ReactNode }) {
  if (!action) return <p>{label}</p>;
  return <details className="observation-details">
    <summary>{label}</summary>
    {action}
  </details>;
}

function ConnectionReading({ configured, error, lastSuccessAt }: {
  configured: boolean;
  error?: string | null;
  lastSuccessAt?: string | null;
}) {
  const time = useObservationTime(lastSuccessAt, deploymentObservationLifetime);
  let label = "Sites à détecter";
  let tone = "neutral";
  if (!configured) {
    label = lastSuccessAt ? "Dernier inventaire conservé" : "Aucune détection";
  } else if (error) {
    label = "Détection en échec";
    tone = "warning";
  } else if (lastSuccessAt) {
    const fresh = observationIsFresh(lastSuccessAt, deploymentObservationLifetime, time);
    label = fresh ? "Inventaire récent" : "Inventaire à actualiser";
    tone = fresh ? "sage" : "warning";
  }
  return <div className="connection-reading">
    <span className={`badge ${tone}`}>{label}</span>
    {lastSuccessAt && <small>Dernière détection réussie le {formatDate(lastSuccessAt)}</small>}
  </div>;
}

export function ConnectionChecks({ configured, access, error, lastSuccessAt, busy, testing, detecting, onTest, onDetect, onConfigure }: {
  configured: boolean;
  access?: ConnectionAccess;
  error?: string | null;
  lastSuccessAt?: string | null;
  busy: boolean;
  testing: boolean;
  detecting: boolean;
  onTest: () => void;
  onDetect: () => void;
  onConfigure: () => void;
}) {
  const accessLabel = !configured ? "Accès à configurer" : !access ? "Accès à tester" : access.error ? "Test d’accès en échec" : "Accès vérifié";
  return <div className="connection-checks">
    <section>
      <h3>Accès au compte</h3>
      <div className="connection-reading">
        <span className={`badge ${access?.error ? "warning" : access ? "sage" : "neutral"}`}>{accessLabel}</span>
        {access && <small>Dernier test le {formatDate(access.checkedAt)}</small>}
      </div>
      {access?.error && <p className="connection-error" role="alert">{access.error}</p>}
      <button type="button" className="button secondary" disabled={busy} onClick={configured ? onTest : onConfigure}>
        {testing ? "Test en cours…" : configured ? "Tester l’accès" : "Configurer l’accès"}
      </button>
    </section>
    <section>
      <h3>Inventaire des sites</h3>
      <ConnectionReading configured={configured} error={error} lastSuccessAt={lastSuccessAt} />
      {configured && error && <p className="connection-error" role="alert">{error}</p>}
      <button type="button" className="button secondary" disabled={!configured || busy} onClick={onDetect}>
        {detecting ? "Détection en cours…" : "Détecter les sites"}
      </button>
    </section>
  </div>;
}
