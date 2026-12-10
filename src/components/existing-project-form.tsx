"use client";

import type { RailwayState } from "@/lib/railway-types";
import type { DatabaseOption } from "@/lib/project-database-catalog";
import type { HostingDiscovery } from "@/lib/types";
import type { VercelState } from "@/lib/vercel-types";
import { connectionProviders, type HostedProjectSearch } from "@/lib/connection-types";
import { Link2, Loader2, Search, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { DatabaseAttachmentFields, readDatabaseAttachment } from "./database-attachment-fields";
import { EmptyState, Modal, ProviderBadge } from "./ui";

type Candidate = {
  key: string;
  name: string;
  description: string;
  provider: string;
  path: string;
  projectId?: string;
};
export function ExistingProjectForm({
  request,
  onAdded,
  onClose,
  onConnections,
  initialSearch,
}: {
  request: (path: string, method?: string, payload?: unknown) => Promise<any>;
  onAdded: (id: string, alreadyFollowed: boolean, collectionQueued: boolean) => Promise<void>;
  onClose: () => void;
  onConnections: (search: HostedProjectSearch) => void;
  initialSearch?: HostedProjectSearch;
}) {
  const [items, setItems] = useState<Candidate[]>([]);
  const [query, setQuery] = useState(initialSearch?.query ?? "");
  const [provider, setProvider] = useState<HostedProjectSearch["provider"]>(initialSearch?.provider ?? "");
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failures, setFailures] = useState<string[]>([]);
  const [created, setCreated] = useState<{ projectId: string; collectionQueued?: boolean } | null>(null);
  const [databaseOptions, setDatabaseOptions] = useState<DatabaseOption[]>([]);
  const [databaseOptionsError, setDatabaseOptionsError] = useState(false);
  const [databaseSelection, setDatabaseSelection] = useState("");
  const databaseFormId = useId();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    search.current?.focus();
    let alive = true;
    Promise.allSettled([
      request("connections"),
      request("vercel"),
      request("railway"),
      request("projects/database-options"),
    ]).then((results) => {
      if (!alive) return;
      const candidates: Candidate[] = [];
      const [hosting, vercel, railway, databases] = results;
      if (databases.status === "fulfilled") setDatabaseOptions(databases.value);
      setDatabaseOptionsError(databases.status === "rejected");
      if (hosting.status === "fulfilled") {
        const discoveries = hosting.value.discoveries as Record<
          string,
          HostingDiscovery
        >;
        for (const discovery of Object.values(discoveries))
          for (const item of discovery.installations) {
            if (
              item.ignored ||
              item.missingSince ||
              !item.domains.length ||
              item.inspectionError ||
              ![
                "wordpress",
                "dolibarr",
                "next-static",
                "static",
                "php",
              ].includes(item.kind) ||
              (!item.project && item.candidates.length)
            )
              continue;
            candidates.push({
              key: `hosting:${item.id}`,
              name: item.project?.name || item.domains[0],
              description: item.domains.join(", "),
              provider: "o2switch",
              path: `installations/${item.id}/create`,
              projectId: item.project?.id,
            });
          }
      }
      if (vercel.status === "fulfilled")
        for (const item of (vercel.value as VercelState).projects) {
          if (item.excluded || item.missingSince) continue;
          candidates.push({
            key: `vercel:${item.connectionId}:${item.id}`,
            name: item.name,
            description:
              item.domains.map((d) => d.name).join(", ") || item.teamName,
            provider: "Vercel",
            path: `vercel/${item.connectionId}/projects/${item.id}/create`,
            projectId: item.projectId || undefined,
          });
        }
      if (railway.status === "fulfilled")
        for (const item of (railway.value as RailwayState).projects) {
          if (item.missingSince) continue;
          candidates.push({
            key: `railway:${item.connectionId}:${item.id}`,
            name: item.name,
            description:
              item.services.flatMap((s) => s.domains).join(", ") ||
              item.workspaceName,
            provider: "Railway",
            path: `railway/${item.connectionId}/projects/${item.id}/create`,
            projectId: item.projectId || undefined,
          });
        }
      setItems(
        candidates.sort(
          (a, b) =>
            Number(!!a.projectId) - Number(!!b.projectId) ||
            a.name.localeCompare(b.name, "fr"),
        ),
      );
      setFailures(
        [hosting, vercel, railway].flatMap((r, i) =>
          r.status === "rejected" ? [["o2switch", "Vercel", "Railway"][i]] : [],
        ),
      );
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [request]);
  const filtered = items.filter(
    (i) =>
      (!provider || i.provider === provider) &&
      `${i.name} ${i.description}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const choice = items.find((i) => i.key === selected);
  function selectSite(key: string) {
    setSelected(key);
    setDatabaseSelection("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!choice || busy) return;
    const database = databaseSelection && !created && !choice.projectId
      ? readDatabaseAttachment(new FormData(event.currentTarget), databaseSelection)
      : undefined;
    setBusy(true);
    setError("");
    try {
      const result = created || (choice.projectId ? { projectId: choice.projectId } : await request(choice.path, "POST", { database }));
      setCreated(result);
      await onAdded(result.projectId, !!choice.projectId, !!result.collectionQueued);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Ajouter un projet"
      description="Choisissez un site détecté chez vos hébergeurs. Les projets déjà suivis ouvrent leur fiche."
      onClose={() => !busy && onClose()}
      wide
    >
      <div className="existing-project-body">
        <div className="existing-project-tools">
          <div className="existing-project-search">
            <Search aria-hidden="true" size={17} />
            <input
              ref={search}
              type="search"
              autoComplete="off"
              spellCheck={false}
              aria-label="Rechercher un projet hébergé"
              placeholder="Nom ou domaine…"
              value={query}
              disabled={busy || !!created}
              onChange={(e) => {
                setQuery(e.target.value);
                selectSite("");
              }}
            />
            {query && !busy && !created && (
              <button
                type="button"
                className="existing-project-search-clear"
                aria-label="Effacer la recherche"
                onClick={() => {
                  setQuery("");
                  selectSite("");
                  search.current?.focus();
                }}
              >
                <X aria-hidden="true" size={15} />
              </button>
            )}
          </div>
          <select
            aria-label="Filtrer par hébergeur"
            value={provider}
            disabled={busy || !!created}
            onChange={(e) => {
              setProvider(connectionProviders.find(item => item === e.target.value) ?? "");
              selectSite("");
            }}
          >
            <option value="">Tous les hébergeurs</option>
            {connectionProviders.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </div>
        {failures.length > 0 && (
          <p className="connection-error" role="alert">
            Impossible de charger {failures.join(", ")}. Retrouvez ces comptes
            dans Connexions pour réessayer.
          </p>
        )}
        {loading ? (
          <div className="loading">
            <Loader2 className="spin" size={18} />
            Chargement des sites détectés…
          </div>
        ) : !filtered.length ? (
          <EmptyState
            icon={Link2}
            title="Aucun projet disponible"
            description={
              query || provider
                ? "Essayez une autre recherche ou un autre hébergeur."
                : "Connectez votre hébergeur ou synchronisez ses sites depuis Connexions."
            }
          />
        ) : (
          <fieldset
            className="existing-project-list"
            disabled={busy || !!created}
          >
            <legend className="sr-only">Projet à lier</legend>
            {filtered.map((item) => (
              <label key={item.key}>
                <input
                  type="radio"
                  name="existing-project"
                  checked={selected === item.key}
                  onChange={() => selectSite(item.key)}
                />
                <span>
                  <strong>{item.name}</strong>
                  <small>{item.description}</small>
                  {item.projectId && <small>Déjà suivi dans votre parc</small>}
                </span>
                <ProviderBadge name={item.provider} />
              </label>
            ))}
          </fieldset>
        )}
        <form id={databaseFormId} onSubmit={submit}>
          {choice && !choice.projectId && <fieldset className="database-attachment-fields existing-project-database" disabled={busy || !!created}>
            <DatabaseAttachmentFields options={databaseOptions} optional selection={databaseSelection} onSelect={setDatabaseSelection} />
            {databaseOptionsError && <p className="subtle">Le catalogue des bases est indisponible.</p>}
            {databaseSelection === "new" && <p className="subtle">La collecte démarre dès que l’accès de lecture de la base est configuré dans Vigie.</p>}
          </fieldset>}
        </form>
        <p className="existing-project-hint">
          Un site manque ou nécessite un rattachement manuel ?{" "}
          <button
            className="text-button"
            disabled={busy}
            onClick={() => onConnections({ provider, query })}
          >
            Ouvrir les connexions
          </button>
        </p>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>Annuler</button>
        <button
          className="button primary"
          disabled={!choice || busy || loading}
          type="submit"
          form={databaseFormId}
        >
          {busy ? <Loader2 size={15} className="spin" /> : <Link2 size={15} />}
          {choice?.projectId ? "Ouvrir la fiche" : "Ajouter et lancer la collecte"}
        </button>
      </div>
    </Modal>
  );
}
