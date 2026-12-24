import { createVerificationCodeAtoms } from "@t3tools/client-runtime/fork/verificationCode";

import { connectionAtomRuntime } from "~/connection/runtime";
import { authEnvironment } from "~/state/auth";

export const verificationCodeEnvironment = createVerificationCodeAtoms(
  connectionAtomRuntime,
  authEnvironment.accessChanges,
);
