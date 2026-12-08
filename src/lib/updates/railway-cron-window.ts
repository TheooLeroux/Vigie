import { setTimeout as pause } from "node:timers/promises";

const lead = 5 * 60_000;
const grace = 5 * 60_000;
const pollInterval = 5_000;
export const railwayCronWaitBudget = 7 * 60_000;

type Instance = { status: string };
type CronReadiness = "running" | "outside-window" | "missed";

export async function awaitRailwayCronInstance({
  instances, nextRunAt, previousRunAt, deadline, read,
}: {
  instances: Instance[];
  nextRunAt: string | null;
  previousRunAt?: string | null;
  deadline: number;
  read: () => Promise<Instance[]>;
}, clock: { now: () => number; pause: (duration: number) => Promise<void> } = { now: Date.now, pause }): Promise<CronReadiness> {
  const running = (values: Instance[]) => values.length > 0 && values.every(value => value.status === "RUNNING");
  if (running(instances)) return "running";

  const now = clock.now();
  const windows = [nextRunAt, previousRunAt]
    .map(value => value ? Date.parse(value) : NaN)
    .filter(time => time > now - grace && time <= now + lead)
    .sort((a, b) => a - b);
  if (!windows.length) return "outside-window";
  const due = windows[0];
  const stop = Math.min(windows[windows.length - 1] + grace, deadline);
  if (!(stop > now) || due > stop) return "outside-window";

  while (clock.now() < stop) {
    const beforeWindow = due - clock.now();
    await clock.pause(Math.min(stop - clock.now(), beforeWindow > 0 ? beforeWindow : pollInterval));
    if (clock.now() >= stop) break;
    if (running(await read())) return "running";
  }
  return "missed";
}
