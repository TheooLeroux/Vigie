"use client";

import type { DatabaseOption, DatabaseProvider } from "@/lib/project-database-catalog";
import type { DatabaseAttachment } from "@/lib/project-databases";
import { Field } from "./ui";

export const databaseProviderLabels: Record<DatabaseProvider, string> = {
  supabase: "Supabase",
  neon: "Neon",
  "railway-postgres": "PostgreSQL sur Railway",
  postgres: "PostgreSQL",
  convex: "Convex",
  other: "Autre",
};

export function readDatabaseAttachment(fields: FormData, selection: string): DatabaseAttachment {
  if (selection !== "new") return { kind: "monitored", targetId: selection };
  return {
    kind: "new",
    provider: fields.get("provider") as DatabaseProvider,
    name: String(fields.get("name") ?? ""),
    reference: String(fields.get("reference") ?? ""),
  };
}

export function DatabaseAttachmentFields({ options, selection, onSelect, optional = false }: {
  options: DatabaseOption[];
  selection: string;
  onSelect: (selection: string) => void;
  optional?: boolean;
}) {
  return <>
    {(optional || options.length > 0) && <Field label={optional ? "Base de données (facultatif)" : "Base de données"}>
      <select value={selection} required={!optional} onChange={event => onSelect(event.target.value)} autoFocus={!optional}>
        <option value="">{optional ? "Aucune base" : "Choisir une base"}</option>
        {options.map(option => <option key={option.id} value={option.id}>{option.name} · {databaseProviderLabels[option.provider]}</option>)}
        <option value="new">Déclarer une nouvelle base</option>
      </select>
    </Field>}
    {selection === "new" && <>
      <Field label="Type de base">
        <select name="provider" required>
          {Object.entries(databaseProviderLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      <Field label="Nom de la base">
        <input name="name" required maxLength={100} autoFocus={!optional && options.length === 0} />
      </Field>
      <Field label="Référence (facultative)" hint="Identifiant chez l’hébergeur, sans URL ni identifiants de connexion.">
        <input name="reference" maxLength={100} pattern="[a-zA-Z0-9._\-]*" />
      </Field>
    </>}
  </>;
}
