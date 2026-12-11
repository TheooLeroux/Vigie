export function hostedTestEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", CI: "true" };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SystemRoot"]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

// Only simple unconditional npm invocations count as a completed check.
export function coversTestScript(command: unknown, script: string) {
  if (typeof command !== "string") return false;
  const steps = command.split("&&").map(step => step.trim());
  return steps.every(step => /^npm run test:[\w-]+$/.test(step)) && steps.includes("npm run " + script);
}

export function invokesPlaywright(scripts: Record<string, unknown>) {
  return ["test", "test:e2e", "test:integration"].some(key =>
    typeof scripts[key] === "string" && /(?:^|&&)\s*(?:npx\s+)?playwright test(?:\s|$)/.test(scripts[key] as string));
}
