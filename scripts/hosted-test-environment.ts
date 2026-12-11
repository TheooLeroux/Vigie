export function hostedTestEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", CI: "true" };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SystemRoot"]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}
