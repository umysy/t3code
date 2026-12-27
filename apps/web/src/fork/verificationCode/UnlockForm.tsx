import type { VerificationCodeLock } from "@t3tools/contracts/fork/verificationCodeLock";
import type { VerificationCodeRefusedError } from "@t3tools/contracts/fork/verificationCode";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowSecond } from "~/hooks/useNowSecond";
import { codeDigits } from "./verificationCode.logic";

export type UnlockOutcome =
  | { readonly ok: true; readonly wrongCodes: number }
  /** A string says what went wrong before the host looked at the code. */
  | { readonly ok: false; readonly error: VerificationCodeRefusedError | string | null };

export interface UnlockFormProps {
  readonly host: string;
  readonly lock: VerificationCodeLock;
  readonly unlock: (code: string) => Promise<UnlockOutcome>;
  /** Null when nobody answered, or when nothing keeps this device out anymore. */
  readonly checkLock: () => Promise<VerificationCodeLock | null>;
}

export function UnlockForm({ host, lock: readLock, unlock, checkLock }: UnlockFormProps) {
  const gt = useGT();
  const [newerLock, setNewerLock] = useState<VerificationCodeLock | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const ownWrongCodes = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  const lock = newerLock ?? readLock;
  const pausedUntil = lock.state === "paused" ? DateTime.toEpochMillis(lock.until) : null;
  const pauseOver = useDeadlinePassed(pausedUntil);
  const paused = pausedUntil !== null && !pauseOver;

  const submit = async () => {
    setBusy(true);
    const outcome = await unlock(code);
    setConnecting(outcome.ok);
    if (outcome.ok) {
      const others = outcome.wrongCodes - ownWrongCodes.current;
      if (others > 0) {
        toastManager.add({
          type: "warning",
          title: gt`${plural(
            { count: others },
            {
              one: part`${{ count: others }} wrong code was entered since you last unlocked.`,
              other: part`${{ count: others }} wrong codes were entered since you last unlocked.`,
            },
          )}`,
        });
      }
      setError(null);
    } else if (outcome.error === null || typeof outcome.error === "string") {
      setError(outcome.error);
    } else {
      const refusal = outcome.error;
      if (refusal.reason === "wrong_code") ownWrongCodes.current += 1;
      setNewerLock(refusal.lock);
      setError(
        refusal.lock.state !== "locked"
          ? null
          : refusal.reason === "code_already_used"
            ? gt`This code was already used. Wait for a new one.`
            : gt`${plural(
                { count: refusal.triesLeft },
                {
                  one: part`Wrong code. ${{ count: refusal.triesLeft }} try left.`,
                  other: part`Wrong code. ${{ count: refusal.triesLeft }} tries left.`,
                },
              )}`,
      );
    }
    setCode("");
    setBusy(false);
    input.current?.focus();
  };

  const checkAgain = async () => {
    setBusy(true);
    const next = await checkLock();
    if (next !== null) setNewerLock(next);
    setBusy(false);
  };

  if (lock.state === "stopped") {
    return (
      <div className="flex flex-col items-center gap-4">
        <p role="alert" className="text-sm text-muted-foreground">
          <T>
            Unlocking is turned off for this device after too many wrong codes. Open T3 Code on{" "}
            <Var>{host}</Var> to turn it back on.
          </T>
        </p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void checkAgain()}>
          <T>Check again</T>
        </Button>
      </div>
    );
  }
  return (
    <form
      className="flex w-full flex-col items-center gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (code.length === 6 && !busy && !paused) void submit();
      }}
    >
      <p className="text-sm text-muted-foreground">
        <T>
          Enter the 6-digit code for <Var>{host}</Var> from your authenticator app.
        </T>
      </p>
      <div className="flex items-center gap-2">
        <div className="w-32">
          <Input
            ref={input}
            data-broadcast-field
            aria-label={gt`6-digit code`}
            aria-invalid={error !== null}
            autoComplete="one-time-code"
            autoFocus
            disabled={paused}
            font="mono"
            inputMode="numeric"
            // Read-only instead of disabled, so the field keeps the focus for the next try.
            readOnly={busy}
            value={code}
            onChange={(event) => setCode(codeDigits(event.target.value))}
          />
        </div>
        <Button type="submit" disabled={busy || paused || code.length !== 6}>
          {gt({ context: "verb, opens a locked machine with a code" })`Unlock`}
        </Button>
      </div>
      {paused ? (
        <p role="alert" className="text-xs text-destructive">
          <PauseText untilMs={pausedUntil} />
        </p>
      ) : error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : connecting ? (
        // Goes away with this form once the host is connected.
        <p role="status" className="text-xs text-muted-foreground">
          <T>Connecting…</T>
        </p>
      ) : null}
    </form>
  );
}

/** On its own, so that only the sentence follows the clock. */
function PauseText({ untilMs }: { readonly untilMs: number }) {
  const gt = useGT();
  const minutes = Math.max(1, Math.ceil((untilMs - useNowSecond()) / 60_000));
  return gt`${plural(
    { count: minutes },
    {
      one: part`Too many wrong codes. Try again in ${{ count: minutes }} minute.`,
      other: part`Too many wrong codes. Try again in ${{ count: minutes }} minutes.`,
    },
  )}`;
}
