import { Loader2, RefreshCw } from "lucide-react";

export function ProjectActionButton({ label = "Mettre à jour", target, spinning, disabled, onClick }: {
  label?: string;
  target: string;
  spinning: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const description = `${label} · ${target}`;
  return <button type="button" className="button secondary small record-secondary" disabled={disabled}
    aria-label={description} title={description} onClick={onClick}>
    {spinning ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
    {label}
  </button>;
}
