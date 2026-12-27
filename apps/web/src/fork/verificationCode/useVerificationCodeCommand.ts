import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  VerificationCodeEnrollmentError,
  VerificationCodeHostOnlyError,
} from "@t3tools/contracts/fork/verificationCode";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useAtomCommand } from "~/state/use-atom-command";

const isHostOnly = Schema.is(VerificationCodeHostOnlyError);
const isEnrollmentError = Schema.is(VerificationCodeEnrollmentError);

export type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | {
      readonly ok: false;
      readonly refusal: VerificationCodeEnrollmentError["reason"] | null;
      /** Null when nothing went wrong, such as a window that closed meanwhile. */
      readonly message: string | null;
    };

/** Runs a change on `host` and says in the user's language why it was refused. */
export function useVerificationCodeCommand<A, E, W>(
  command: AtomCommand<W, A, E>,
  host: string,
): (value: W) => Promise<Outcome<A>> {
  const gt = useGT();
  const m = useMessages();
  const run = useAtomCommand(command, { reportFailure: false });
  return async (value) => {
    const result = await run(value);
    if (result._tag === "Success") return { ok: true, value: result.value };
    if (isAtomCommandInterrupted(result)) return { ok: false, refusal: null, message: null };
    const error = squashAtomCommandFailure(result);
    if (isHostOnly(error)) {
      return {
        ok: false,
        refusal: null,
        message: gt`To change this, open T3 Code on ${{ host }}.`,
      };
    }
    if (isEnrollmentError(error)) {
      return {
        ok: false,
        refusal: error.reason,
        message:
          error.reason === "wrong_code"
            ? gt`That code doesn’t match. Enter the one the app shows now.`
            : gt`This setup was started again in another window. Scan the new QR code.`,
      };
    }
    return {
      ok: false,
      refusal: null,
      message:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`An error occurred.`,
    };
  };
}

export function showChangeFailure(title: string, outcome: Outcome<unknown>) {
  if (outcome.ok || outcome.message === null) return;
  toastManager.add(stackedThreadToast({ type: "error", title, description: outcome.message }));
}
