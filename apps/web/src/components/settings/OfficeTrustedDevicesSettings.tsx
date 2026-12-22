import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AuthConnectDevice, AuthOfficeTrustedDevice, EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { authEnvironment } from "~/state/auth";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  connectDeviceName,
  describeConnectDeviceClient,
  formatAccessTimestamp,
} from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

function reportFailure(
  title: string,
  result: Parameters<typeof isAtomCommandInterrupted>[0],
  resolve: MessageResolver,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, resolve) ?? error.message)
          : resolve(msg("An error occurred.")),
    }),
  );
}

export function OfficeTrustedDevicesSettings({
  environmentId,
  connectDevices,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly connectDevices: ReadonlyArray<AuthConnectDevice> | null;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const listDevices = useAtomCommand(authEnvironment.listOfficeTrustedDevices, {
    reportFailure: false,
  });
  const addDevice = useAtomCommand(authEnvironment.addOfficeTrustedDevice, {
    reportFailure: false,
  });
  const removeDevice = useAtomCommand(authEnvironment.removeOfficeTrustedDevice, {
    reportFailure: false,
  });

  const [devices, setDevices] = useState<ReadonlyArray<AuthOfficeTrustedDevice>>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [thumbprint, setThumbprint] = useState("");
  const [label, setLabel] = useState("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the environment's office trusted device allowlist on mount
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await listDevices({ environmentId, input: null });
      if (cancelled) return;
      if (result._tag === "Success") {
        setDevices(result.value);
      } else {
        reportFailure(gt`Could not load office trusted devices`, result, resolve);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [environmentId, gt, listDevices, resolve]);

  const handleAdd = async (proofKeyThumbprint: string, deviceLabel?: string) => {
    const trimmedThumbprint = proofKeyThumbprint.trim();
    if (!trimmedThumbprint) return;
    const trimmedLabel = deviceLabel?.trim();
    setBusyId(trimmedThumbprint);
    const result = await addDevice({
      environmentId,
      input: {
        proofKeyThumbprint: trimmedThumbprint,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      },
    });
    if (result._tag === "Success") {
      setDevices((current) => [
        result.value,
        ...current.filter((item) => item.proofKeyThumbprint !== result.value.proofKeyThumbprint),
      ]);
      if (proofKeyThumbprint === thumbprint) {
        setThumbprint("");
        setLabel("");
      }
    } else {
      reportFailure(gt`Could not add trusted device`, result, resolve);
    }
    setBusyId(null);
  };

  const handleRemove = async (proofKeyThumbprint: string) => {
    setBusyId(proofKeyThumbprint);
    const result = await removeDevice({
      environmentId,
      input: { proofKeyThumbprint },
    });
    if (result._tag === "Success") {
      setDevices((current) =>
        current.filter((item) => item.proofKeyThumbprint !== proofKeyThumbprint),
      );
    } else {
      reportFailure(gt`Could not remove trusted device`, result, resolve);
    }
    setBusyId(null);
  };

  const trustedThumbprints = new Set(devices.map((device) => device.proofKeyThumbprint));
  const candidateConnectDevices = (connectDevices ?? []).filter(
    (device) => !trustedThumbprints.has(device.proofKeyThumbprint),
  );

  return (
    <SettingsSection id="office-trusted-devices" title={gt`Office trusted devices`}>
      <div className={ITEM_ROW_CLASSNAME}>
        <p className="text-xs text-muted-foreground">
          {gt`Trusted personal computers and servers can connect with normal T3 authorization without entering an office verification code.`}
        </p>
      </div>
      {loading ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-muted-foreground">
            <T>Loading trusted devices…</T>
          </p>
        </div>
      ) : null}
      {!loading && devices.length === 0 ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-muted-foreground/60">
            <T>No trusted devices added yet.</T>
          </p>
        </div>
      ) : null}
      {devices.map((device) => {
        const busy = busyId === device.proofKeyThumbprint;
        return (
          <div key={device.proofKeyThumbprint} className={ITEM_ROW_CLASSNAME}>
            <div className={ITEM_ROW_INNER_CLASSNAME}>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {device.label ?? device.verificationCode}
                </p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums">{device.verificationCode}</span>
                  <span aria-hidden> · </span>
                  <T>
                    Trusted since{" "}
                    <Var>
                      {formatAccessTimestamp(DateTime.formatIso(device.addedAt), timestampFormat)}
                    </Var>
                  </T>
                </p>
              </div>
              <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={!canWrite || busy}
                  onClick={() => void handleRemove(device.proofKeyThumbprint)}
                >
                  {busy ? gt`Removing…` : gt`Remove`}
                </Button>
              </div>
            </div>
          </div>
        );
      })}
      {canWrite && candidateConnectDevices.length > 0
        ? candidateConnectDevices.map((device) => {
            const busy = busyId === device.proofKeyThumbprint;
            return (
              <div key={device.proofKeyThumbprint} className={ITEM_ROW_CLASSNAME}>
                <div className={ITEM_ROW_INNER_CLASSNAME}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      {describeConnectDeviceClient(device, resolve)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-mono tabular-nums">{device.verificationCode}</span>
                    </p>
                  </div>
                  <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                    <Button
                      size="xs"
                      disabled={busy}
                      onClick={() =>
                        void handleAdd(
                          device.proofKeyThumbprint,
                          connectDeviceName(device, resolve),
                        )
                      }
                    >
                      {busy ? gt`Adding…` : gt`Add`}
                    </Button>
                  </div>
                </div>
              </div>
            );
          })
        : null}
      {canWrite ? (
        <form
          className={ITEM_ROW_CLASSNAME}
          onSubmit={(event) => {
            event.preventDefault();
            void handleAdd(thumbprint, label);
          }}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              aria-label={gt`Device key thumbprint`}
              placeholder={gt`Device key thumbprint`}
              value={thumbprint}
              onChange={(event) => setThumbprint(event.currentTarget.value)}
              disabled={busyId !== null}
            />
            <Input
              aria-label={gt`Device label (optional)`}
              placeholder={gt`Device label (optional)`}
              value={label}
              onChange={(event) => setLabel(event.currentTarget.value)}
              disabled={busyId !== null}
            />
            <Button
              size="sm"
              type="submit"
              disabled={busyId !== null || thumbprint.trim().length === 0}
            >
              <T>Add device</T>
            </Button>
          </div>
        </form>
      ) : null}
    </SettingsSection>
  );
}
