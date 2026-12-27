import type {
  VerificationCodeConfirmInput,
  VerificationCodeDevice,
  VerificationCodeDeviceId,
  VerificationCodeEnrollment,
} from "@t3tools/contracts/fork/verificationCode";
import * as Redacted from "effect/Redacted";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { QRCodeSvg } from "~/components/ui/qr-code";
import { DeviceCodeChoiceRow } from "./DeviceCodeChoice";
import type { Outcome } from "./useVerificationCodeCommand";
import {
  authenticatorUri,
  codeDigits,
  needsCodeByDefault,
  readableKey,
} from "./verificationCode.logic";

interface SetUpProps {
  readonly host: string;
  /** Null replaces the authenticator app and keeps who needs a code. */
  readonly devices: ReadonlyArray<VerificationCodeDevice> | null;
  readonly enroll: () => Promise<Outcome<VerificationCodeEnrollment>>;
  readonly confirm: (input: VerificationCodeConfirmInput) => Promise<Outcome<unknown>>;
  readonly onClose: () => void;
}

export function SetUpVerificationCodeDialog({
  open,
  ...props
}: SetUpProps & { readonly open: boolean }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      {open ? <SetUpPopup {...props} /> : null}
    </Dialog>
  );
}

function SetUpPopup({ host, devices, enroll, confirm, onClose }: SetUpProps) {
  // Only what the person changed, so a device that pairs meanwhile still gets its default.
  const [changed, setChanged] = useState<ReadonlyMap<VerificationCodeDeviceId, boolean>>(
    () => new Map(),
  );
  const [enrollment, setEnrollment] = useState<{
    readonly id: string;
    readonly secret: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsCode = (device: VerificationCodeDevice) =>
    changed.get(device.id) ?? needsCodeByDefault(device);

  const makeKey = async () => {
    const result = await enroll();
    if (result.ok) {
      setEnrollment({ id: result.value.enrollmentId, secret: Redacted.value(result.value.secret) });
    }
    return result;
  };
  const start = async () => {
    setBusy(true);
    const result = await makeKey();
    setError(result.ok ? null : result.message);
    setBusy(false);
  };
  const finish = async (code: string) => {
    if (enrollment === null) return;
    setBusy(true);
    const result = await confirm({
      enrollmentId: enrollment.id,
      code,
      ...(devices === null
        ? {}
        : {
            exemptDevices: devices.filter((device) => !needsCode(device)).map(({ id }) => id),
          }),
    });
    if (result.ok) return onClose();
    // Another window started over, so the key on screen is worthless.
    if (result.refusal === "enrollment_replaced") await makeKey();
    setError(result.message);
    setBusy(false);
  };

  return (
    <DialogPopup className="max-w-lg">
      {enrollment === null ? (
        <>
          <DialogHeader>
            <DialogTitle>
              {devices === null ? (
                <T>Set up a new authenticator app</T>
              ) : (
                <T>Which devices need a code?</T>
              )}
            </DialogTitle>
            <DialogDescription>
              {devices === null ? (
                <T>
                  When you finish, codes from the old app stop working and every unlocked device
                  locks. Which devices need a code stays the same.
                </T>
              ) : (
                <T>
                  A device that needs a code asks for a new one each time you come back to it. When
                  Windows locks there, T3 Code closes your threads and discards messages you haven’t
                  sent.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {devices === null ? null : devices.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No other device is paired yet. New ones need a code unless you say otherwise.</T>
              </p>
            ) : (
              <div className="divide-y divide-border/60 rounded-lg border border-input">
                {devices.map((device) => (
                  <DeviceCodeChoiceRow
                    key={device.id}
                    device={device}
                    codeRequired={needsCode(device)}
                    disabled={busy}
                    onChange={(codeRequired) =>
                      setChanged((current) => new Map(current).set(device.id, codeRequired))
                    }
                  />
                ))}
              </div>
            )}
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button disabled={busy} onClick={() => void start()}>
              <T>Continue</T>
            </Button>
          </DialogFooter>
        </>
      ) : (
        <ScanStep
          key={enrollment.id}
          host={host}
          secret={enrollment.secret}
          turnsOn={devices !== null}
          busy={busy}
          error={error}
          onClose={onClose}
          onCode={finish}
        />
      )}
    </DialogPopup>
  );
}

function ScanStep({
  host,
  secret,
  turnsOn,
  busy,
  error,
  onClose,
  onCode,
}: {
  readonly host: string;
  readonly secret: string;
  readonly turnsOn: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onCode: (code: string) => Promise<void>;
}) {
  const gt = useGT();
  const [code, setCode] = useState("");
  const complete = code.length === 6;
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        if (complete && !busy) void onCode(code).then(() => setCode(""));
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Scan with your authenticator app</T>
        </DialogTitle>
        <DialogDescription>
          <T>Keep the authenticator app on your phone, not on a computer you want to lock.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex justify-center">
          <div className="w-fit rounded-xl bg-white p-3">
            <QRCodeSvg
              value={authenticatorUri(host, secret)}
              size={184}
              level="M"
              marginSize={1}
              title={gt`QR code for your authenticator app`}
            />
          </div>
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">
            <T>Can’t scan? Enter this key instead</T>
          </p>
          <code
            data-broadcast-private
            className="block select-all break-words font-mono text-xs text-foreground"
          >
            {readableKey(secret)}
          </code>
        </div>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-foreground">
            <T>
              6-digit code for <Var>{host}</Var>
            </T>
          </span>
          <Input
            data-broadcast-field
            autoComplete="one-time-code"
            autoFocus
            inputMode="numeric"
            font="mono"
            value={code}
            aria-invalid={error !== null}
            onChange={(event) => setCode(codeDigits(event.target.value))}
          />
        </label>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={busy || !complete}>
          {turnsOn ? gt({ context: "turn a setting on" })`Turn on` : gt`Use this app`}
        </Button>
      </DialogFooter>
    </form>
  );
}
