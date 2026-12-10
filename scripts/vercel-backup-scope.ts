export function filesOnlyProjects(): Set<string> {
  return new Set((process.env.VIGIE_VERCEL_FILES_ONLY_PROJECTS ?? "").split(",").map(value => value.trim()).filter(Boolean));
}
