"use client";
import { useState, type FormEvent } from "react";
import {
  Check,
  AlertCircle,
  Building2,
  Globe2,
  Loader2,
} from "lucide-react";
import { Field, Modal } from "./ui";
import "./project-edit-form.css";
import type {
  Project,
  ProjectDetail,
  Service,
  Client,
} from "@/lib/types";

const technologies = [
  "WordPress",
  "Next.js",
  "React",
  "Node.js",
  "PHP",
  "Laravel",
  "Symfony",
  "HTML / CSS",
  "Astro",
  "Nuxt",
  "Vue.js",
  "Python",
  "Autre",
];
const providers = ["o2switch", "Vercel", "Railway", "Autre"];
type Submit = (data: Record<string, unknown>) => Promise<void>;
function values(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget));
}
function Actions({
  onClose,
  busy,
  label = "Enregistrer",
  canSubmit = true,
}: {
  onClose: () => void;
  busy: boolean;
  label?: string;
  canSubmit?: boolean;
}) {
  return (
    <div className="modal-actions">
      <button
        type="button"
        className="button secondary"
        onClick={onClose}
        disabled={busy}
      >
        Annuler
      </button>
      <button className="button primary" type="submit" disabled={busy || !canSubmit}>
        {busy ? <Loader2 className="spin" size={16} /> : <Check size={16} />}{" "}
        {label}
      </button>
    </div>
  );
}
function FormError({ error }: { error: string }) {
  return error ? (
    <p className="form-error" role="alert">
      <AlertCircle size={16} />
      {error}
    </p>
  ) : null;
}
export function ProjectForm({
  project,
  clients,
  onCreateClient,
  onSubmit,
  onClose,
}: {
  project: Project;
  clients: Client[];
  onCreateClient: (input: Record<string, unknown>) => Promise<Client>;
  onSubmit: Submit;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [initial] = useState(() => ({
    name: project.name, url: project.url, description: project.description, clientId: project.clientId || "",
  }));
  const [draft, setDraft] = useState(initial);
  const changes = Object.fromEntries(
    Object.entries(draft).filter(([key, value]) => value !== initial[key as keyof typeof initial]),
  );
  const { clientId } = draft;
  const setClientId = (id: string) => setDraft(previous => ({ ...previous, clientId: id }));
  const [newClientName, setNewClientName] = useState("");
  const [localClients, setLocalClients] = useState<Client[]>([]);
  async function addClient() {
    setBusy(true);
    setError("");
    try {
      const client = await onCreateClient({ name: newClientName });
      setLocalClients((previous) => [...previous, client]);
      setClientId(client.id);
      setNewClientName("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !Object.keys(changes).length) return;
    if (clientId === "__new") {
      setError("Créez le client avant d’enregistrer le projet.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSubmit({
        ...changes,
        ...(Object.hasOwn(changes, "clientId") && { clientId: clientId || null }),
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Modifier le projet"
      description={project.name}
      onClose={() => !busy && onClose()}
      wide
    >
      <form className="project-edit-form" onSubmit={submit}>
        <div className="project-edit-body">
          <fieldset disabled={busy}>
            <legend><Globe2 size={16} aria-hidden="true" />Identité du site</legend>
            <div className="project-edit-fields">
              <Field label="Nom du projet">
                <input name="name" autoFocus required maxLength={200} value={draft.name}
                  onChange={e => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="URL principale">
                <input name="url" type="url" maxLength={2000} placeholder="https://exemple.fr" value={draft.url}
                  onChange={e => setDraft({ ...draft, url: e.target.value })} />
              </Field>
              <Field label="Description et notes" span>
                <textarea name="description" rows={3} maxLength={10000} placeholder="À quoi sert ce site ?"
                  value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} />
              </Field>
            </div>
          </fieldset>
          <fieldset disabled={busy}>
            <legend><Building2 size={16} aria-hidden="true" />Rattachement</legend>
            <Field label="Client ou organisation">
              <select
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
              >
                <option value="">À rattacher</option>
                {[
                  ...clients,
                  ...localClients.filter(
                    (c) => !clients.some((existing) => existing.id === c.id),
                  ),
                ]
                  .sort((a, b) => a.name.localeCompare(b.name, "fr"))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                <option value="__new">+ Créer un client</option>
              </select>
            </Field>
            {clientId === "__new" && (
              <div className="field span-2">
                <label htmlFor="new-client-name">Nom du nouveau client</label>
                <div className="inline-client-create">
                  <input
                    id="new-client-name"
                    value={newClientName}
                    onChange={(e) => setNewClientName(e.target.value)}
                    maxLength={200}
                  />
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy || !newClientName.trim()}
                    onClick={addClient}
                  >
                    Créer le client
                  </button>
                </div>
              </div>
            )}
          </fieldset>
        </div>
        <FormError error={error} />
        <Actions
          onClose={onClose}
          busy={busy}
          canSubmit={Object.keys(changes).length > 0 && !!draft.name.trim() && clientId !== "__new"}
          label="Enregistrer"
        />
      </form>
    </Modal>
  );
}
export function LinkClientProjectForm({
  client,
  projects,
  onSubmit,
  onClose,
}: {
  client: Client;
  projects: Project[];
  onSubmit: Submit;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const available = projects
    .filter((p) => p.clientId !== client.id)
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return (
    <Modal
      title={`Rattacher un site à ${client.name}`}
      onClose={() => !busy && onClose()}
    >
      <form
        onSubmit={async (e) => {
          const input = values(e);
          setBusy(true);
          setError("");
          try {
            await onSubmit(input);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <Field
            label="Site existant *"
            hint="Si un autre client est indiqué, ce rattachement sera remplacé."
            span
          >
            <select required name="projectId" defaultValue="">
              <option value="" disabled>
                Choisir un site
              </option>
              {available.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.client || "À rattacher"}
                </option>
              ))}
            </select>
          </Field>
          {!available.length && (
            <p className="span-2 subtle">
              Tous les sites du parc sont déjà rattachés à ce client.
            </p>
          )}
        </div>
        <FormError error={error} />
        <Actions onClose={onClose} busy={busy} label="Rattacher le site" />
      </form>
    </Modal>
  );
}
export function ClientForm({
  client,
  onSubmit,
  onClose,
}: {
  client?: Client;
  onSubmit: Submit;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal
      title={client ? "Modifier le client" : "Ajouter un client"}
      description="Une fiche client peut regrouper plusieurs sites et applications."
      onClose={() => !busy && onClose()}
      wide
    >
      <form
        onSubmit={async (e) => {
          const input = values(e);
          setBusy(true);
          setError("");
          try {
            await onSubmit(input);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <Field label="Nom du client *" span>
            <input
              autoFocus
              required
              name="name"
              maxLength={200}
              defaultValue={client?.name}
            />
          </Field>
          <Field label="Contact principal">
            <input
              name="contactName"
              maxLength={200}
              defaultValue={client?.contactName}
            />
          </Field>
          <Field label="Adresse email">
            <input
              name="email"
              type="email"
              maxLength={320}
              defaultValue={client?.email}
            />
          </Field>
          <Field label="Téléphone">
            <input
              name="phone"
              type="tel"
              maxLength={80}
              defaultValue={client?.phone}
            />
          </Field>
          <Field label="Site du client">
            <input
              name="website"
              type="url"
              placeholder="https://"
              defaultValue={client?.website}
            />
          </Field>
          <Field label="Notes" span>
            <textarea
              name="notes"
              rows={4}
              maxLength={10000}
              defaultValue={client?.notes}
            />
          </Field>
        </div>
        <FormError error={error} />
        <Actions
          onClose={onClose}
          busy={busy}
          label={client ? "Enregistrer" : "Créer le client"}
        />
      </form>
    </Modal>
  );
}
export function EnvironmentForm({
  onSubmit,
  onClose,
}: {
  onSubmit: Submit;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal
      title="Ajouter un environnement"
      description="Séparez les informations de production, préproduction et développement."
      onClose={() => !busy && onClose()}
    >
      <form
        onSubmit={async (e) => {
          const v = values(e);
          setBusy(true);
          try {
            await onSubmit(v);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <Field label="Nom *" span>
            <input
              autoFocus
              name="name"
              required
              placeholder="Ex. Préproduction"
            />
          </Field>
          <Field label="Type" span>
            <select name="kind">
              <option value="staging">Préproduction</option>
              <option value="production">Production</option>
              <option value="development">Développement</option>
            </select>
          </Field>
          <Field label="URL" span>
            <input
              name="url"
              type="url"
              placeholder="https://staging.exemple.fr"
            />
          </Field>
        </div>
        <FormError error={error} />
        <Actions onClose={onClose} busy={busy} />
      </form>
    </Modal>
  );
}
export function ServiceForm({
  detail,
  service,
  onSubmit,
  onClose,
}: {
  detail: ProjectDetail;
  service?: Service;
  onSubmit: Submit;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal
      title={service ? "Modifier le service" : "Ajouter un service"}
      description="Un frontend, une API ou un traitement appartient à un environnement précis."
      onClose={() => !busy && onClose()}
      wide
    >
      <form
        onSubmit={async (e) => {
          const v = values(e);
          setBusy(true);
          try {
            await onSubmit(v);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <Field label="Nom du service *">
            <input
              autoFocus
              name="name"
              required
              defaultValue={service?.name}
              placeholder="Ex. API métier"
            />
          </Field>
          <Field label="Environnement">
            <select name="environmentId" defaultValue={service?.environmentId}>
              {detail.environments.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Type">
            <select name="kind" defaultValue={service?.kind || "web"}>
              <option value="web">Site / Frontend</option>
              <option value="api">API</option>
              <option value="worker">Traitement / Worker</option>
              <option value="database">Base de données</option>
            </select>
          </Field>
          <Field label="Technologie">
            <input
              name="technology"
              list="technologies"
              defaultValue={service?.technology}
              placeholder="Choisir ou saisir…"
            />
            <datalist id="technologies">
              {technologies.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </datalist>
          </Field>
          <Field label="Hébergeur">
            <input
              name="provider"
              list="providers"
              defaultValue={service?.provider}
              placeholder="Choisir ou saisir…"
            />
            <datalist id="providers">
              {[...providers, "Neon", "Supabase"].map((t) => (
                <option key={t}>{t}</option>
              ))}
            </datalist>
          </Field>
          <Field label="URL du service">
            <input
              name="url"
              type="url"
              defaultValue={service?.url}
              placeholder="https://api.exemple.fr"
            />
          </Field>
          <Field label="Runtime déclaré">
            <input
              name="runtime"
              defaultValue={service?.runtime}
              placeholder="Node.js, PHP…"
            />
          </Field>
          <Field label="Version déclarée">
            <input
              name="version"
              defaultValue={service?.version}
              placeholder="Ex. 8.3.12"
            />
          </Field>
          <Field label="Dépôt Git" span>
            <input
              name="repository"
              type="url"
              defaultValue={service?.repository}
              placeholder="https://github.com/…"
            />
          </Field>
        </div>
        <FormError error={error} />
        <Actions onClose={onClose} busy={busy} />
      </form>
    </Modal>
  );
}
