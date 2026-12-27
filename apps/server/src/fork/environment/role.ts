import { EnvironmentRole } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ServerConfig from "../../config.ts";
const environmentRoleFileName = "environment-role";

const roleFromString = (value: string): EnvironmentRole | undefined => {
  const normalized = value.trim();
  return normalized === "development" || normalized === "test" || normalized === "production"
    ? normalized
    : undefined;
};

const defaultEnvironmentRole = (
  serverConfig: Pick<ServerConfig.ServerConfig["Service"], "devUrl">,
  env: NodeJS.ProcessEnv,
): EnvironmentRole =>
  serverConfig.devUrl !== undefined ? "development" : env.VITEST === "true" ? "test" : "production";

export class ServerEnvironmentRoleSafetyError extends Schema.TaggedError<ServerEnvironmentRoleSafetyError>()(
  "ServerEnvironmentRoleSafetyError",
  {
    role: EnvironmentRole,
    stateDir: Schema.String,
    liveStateDir: Schema.String,
  },
) {
  override get message(): string {
    return `The ${this.role} environment cannot use the live T3 state directory '${this.liveStateDir}'. Use an isolated --home-dir or worktree .t3 directory.`;
  }
}

export const resolveSafeEnvironmentRole = Effect.fn("ServerEnvironment.resolveSafeEnvironmentRole")(
  function* (serverConfig: Pick<ServerConfig.ServerConfig["Service"], "stateDir" | "devUrl">) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostPlatform = yield* HostProcess.Platform;
    const environmentRolePath = path.join(serverConfig.stateDir, environmentRoleFileName);
    const env = yield* HostProcess.Environment;
    const configuredRole = roleFromString(env.T3CODE_ENVIRONMENT_ROLE ?? "");
    const persistedRole = yield* fileSystem.readFileString(environmentRolePath).pipe(
      Effect.map((value) => roleFromString(value)),
      Effect.orElseSucceed(() => undefined),
    );
    // A dev or test server keeps its role even in a directory a production server marked.
    const runtimeRole = defaultEnvironmentRole(serverConfig, env);
    const environmentRole =
      configuredRole ??
      (runtimeRole !== "production" ? runtimeRole : undefined) ??
      persistedRole ??
      runtimeRole;
    const liveStateDir = path.join(yield* HostProcess.HomeDirectory, ".t3", "userdata");
    const resolvedStateDir = yield* fileSystem
      .realPath(serverConfig.stateDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(serverConfig.stateDir)));
    const resolvedLiveStateDir = yield* fileSystem
      .realPath(liveStateDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(liveStateDir)));
    const normalize = (value: string) => (hostPlatform === "win32" ? value.toLowerCase() : value);
    if (
      environmentRole !== "production" &&
      (normalize(resolvedStateDir) === normalize(resolvedLiveStateDir) ||
        normalize(path.resolve(serverConfig.stateDir)) === normalize(path.resolve(liveStateDir)))
    ) {
      return yield* new ServerEnvironmentRoleSafetyError({
        role: environmentRole,
        stateDir: serverConfig.stateDir,
        liveStateDir,
      });
    }
    const persistRole = Effect.gen(function* () {
      if (persistedRole !== environmentRole) {
        const tempPath = yield* fileSystem.makeTempFileScoped({
          directory: serverConfig.stateDir,
          prefix: ".environment-role-",
        });
        yield* fileSystem.writeFileString(tempPath, `${environmentRole}\n`);
        yield* fileSystem.rename(tempPath, environmentRolePath);
      }
    });
    return { environmentRole, persistRole };
  },
);
