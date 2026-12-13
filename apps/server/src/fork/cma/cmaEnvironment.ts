import * as NodePath from "node:path";

/** Resolves the CMA state root owned by this T3 server. */
export const resolveCmaDirectory = (environment: NodeJS.ProcessEnv): string | undefined => {
  const explicit = environment.CODEX_MULTI_AUTH_DIR?.trim();
  if (explicit) return explicit;
  const configured = environment.T3CODE_CMA_DIR?.trim();
  if (configured) return configured;
  const t3Home = environment.T3CODE_HOME?.trim();
  return t3Home ? NodePath.join(t3Home, "codex-multi-auth") : undefined;
};

export const cmaProcessEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const directory = resolveCmaDirectory(environment);
  if (!directory || environment.CODEX_MULTI_AUTH_DIR?.trim()) return environment;
  return { ...environment, CODEX_MULTI_AUTH_DIR: directory };
};
