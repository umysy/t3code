import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VerificationCodeConfirmInput,
  VerificationCodeDevice,
  VerificationCodeDeviceId,
  VerificationCodeDeviceInput,
  VerificationCodeEnrollment,
  VerificationCodeSettings as Settings,
} from "@t3tools/contracts/fork/verificationCode";
import { TriangleAlertIcon } from "lucide-react";
import { T, part, plural, useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentQueryData } from "~/state/query";
import { DeviceCodeChoiceRow, useDeviceName } from "./DeviceCodeChoice";
import { SetUpVerificationCodeDialog } from "./SetUpVerificationCodeDialog";
import { verificationCodeEnvironment } from "./state";
import {
  type Outcome,
  showChangeFailure,
  useVerificationCodeCommand,
} from "./useVerificationCodeCommand";

const RECONNECT_MINUTES = [1, 2, 5, 10];

export interface VerificationCodeActions {
  readonly enroll: () => Promise<Outcome<VerificationCodeEnrollment>>;
  readonly confirm: (input: VerificationCodeConfirmInput) => Promise<Outcome<unknown>>;
  readonly turnOff: () => Promise<Outcome<unknown>>;
  readonly setDevice: (input: VerificationCodeDeviceInput) => Promise<Outcome<unknown>>;
  readonly setReconnectMinutes: (minutes: number) => Promise<Outcome<unknown>>;
  readonly restoreDevice: (device: VerificationCodeDeviceId) => Promise<Outcome<unknown>>;
}

/** Which devices have to enter a verification code before they can use `host`. */
export function VerificationCodeSettings({
  environmentId,
  host,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string;
}) {
  const settings = useEnvironmentQueryData(
    verificationCodeEnvironment.settings({ environmentId, input: null }),
  );
  const enroll = useVerificationCodeCommand(verificationCodeEnvironment.enroll, host);
  const confirm = useVerificationCodeCommand(verificationCodeEnvironment.confirm, host);
  const turnOff = useVerificationCodeCommand(verificationCodeEnvironment.turnOff, host);
  const setDevice = useVerificationCodeCommand(verificationCodeEnvironment.setDevice, host);
  const setReconnectMinutes = useVerificationCodeCommand(
    verificationCodeEnvironment.setReconnectMinutes,
    host,
  );
  const restoreDevice = useVerificationCodeCommand(verificationCodeEnvironment.restoreDevice, host);
  // Environments that predate verification codes have nothing to show.
  if (settings === null) return null;
  return (
    <VerificationCodeSettingsView
      host={host}
      settings={settings}
      actions={{
        enroll: () => enroll({ environmentId, input: null }),
        confirm: (input) => confirm({ environmentId, input }),
        turnOff: () => turnOff({ environmentId, input: null }),
        setDevice: (input) => setDevice({ environmentId, input }),
        setReconnectMinutes: (input) => setReconnectMinutes({ environmentId, input }),
        restoreDevice: (input) => restoreDevice({ environmentId, input }),
      }}
    />
  );
}

export function VerificationCodeSettingsView({
  host,
  settings,
  actions,
}: {
  readonly host: string;
  readonly settings: Settings;
  readonly actions: VerificationCodeActions;
}) {
  const gt = useGT();
  const setting = useSearchableSetting()("verification-code");
  const [setUp, setSetUp] = useState<"turn-on" | "new-app" | null>(null);
  const [turningOff, setTurningOff] = useState(false);
  const { enabled, devices, reconnectMinutes } = settings;

  const requestTurnOff = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Turn off “Require verification code” on ${{ host }}?
This removes the protection. Every paired device can then use ${{ host }} without a code.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setTurningOff(true);
    showChangeFailure(gt`Could not turn off verification codes`, await actions.turnOff());
    setTurningOff(false);
  };

  return (
    <SettingsSection {...setting} hideTitle>
      <SettingsRow
        title={setting.title}
        description={gt`Devices need a 6-digit code from your authenticator app before they can use this machine.`}
        status={
          <>
            {settings.legacyOfficeMode && !enabled ? (
              <span className="flex items-start gap-1.5 text-warning-foreground">
                <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <T>
                  Your old office mode settings no longer work. Turn on “Require verification code”
                  here.
                </T>
              </span>
            ) : null}
            {devices === undefined ? (
              <span className="block">{gt`To change this, open T3 Code on ${{ host }}.`}</span>
            ) : null}
          </>
        }
        control={
          <Switch
            checked={enabled}
            disabled={devices === undefined || turningOff}
            aria-label={setting.title}
            onCheckedChange={(checked) => {
              if (checked) setSetUp("turn-on");
              else void requestTurnOff();
            }}
          />
        }
      />
      {enabled && devices !== undefined ? (
        <>
          <SettingsRow
            title={gt`Authenticator app`}
            description={gt`New phone, or lost the old one? Set up a new app and its codes replace the old ones.`}
            control={
              <Button size="xs" variant="outline" onClick={() => setSetUp("new-app")}>
                <T>Set up again</T>
              </Button>
            }
          />
          {reconnectMinutes === undefined ? null : (
            <ReconnectTime minutes={reconnectMinutes} onChange={actions.setReconnectMinutes} />
          )}
          {devices.map((device) => (
            <PairedDevice key={device.id} host={host} device={device} actions={actions} />
          ))}
        </>
      ) : null}
      <SetUpVerificationCodeDialog
        open={setUp !== null}
        host={host}
        devices={setUp === "turn-on" ? (devices ?? []) : null}
        enroll={actions.enroll}
        confirm={actions.confirm}
        onClose={() => setSetUp(null)}
      />
    </SettingsSection>
  );
}

function ReconnectTime({
  minutes,
  onChange,
}: {
  readonly minutes: number;
  readonly onChange: VerificationCodeActions["setReconnectMinutes"];
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const title = gt`Time to reconnect`;
  const label = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} minute`, other: part`${{ count }} minutes` })}`;

  const change = async (next: number) => {
    setBusy(true);
    showChangeFailure(gt`Could not change the time to reconnect`, await onChange(next));
    setBusy(false);
  };

  return (
    <SettingsRow
      title={title}
      description={gt`If an unlocked device loses its connection, it needs no new code when it is back within this time. A longer time applies after its next unlock.`}
      control={
        <Select<number>
          value={minutes}
          disabled={busy}
          onValueChange={(next) => {
            if (next !== null && next !== minutes) void change(next);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-auto" aria-label={title}>
            <SelectValue>{label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {RECONNECT_MINUTES.map((choice) => (
              <SelectItem hideIndicator key={choice} value={choice}>
                {label(choice)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function PairedDevice({
  host,
  device,
  actions,
}: {
  readonly host: string;
  readonly device: VerificationCodeDevice;
  readonly actions: VerificationCodeActions;
}) {
  const gt = useGT();
  const name = useDeviceName()(device);
  const [busy, setBusy] = useState(false);

  const change = async (codeRequired: boolean) => {
    if (!codeRequired) {
      const confirmed = await requestConfirmDialog(
        gt`Let ${{ device: name }} use ${{ host }} without a code?
This removes the protection from that device. Whoever uses it can then use ${{ host }}, until you change it back.`,
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
    }
    setBusy(true);
    showChangeFailure(
      gt`Could not change ${{ device: name }}`,
      await actions.setDevice({ id: device.id, codeRequired }),
    );
    setBusy(false);
  };
  const allowAgain = async () => {
    setBusy(true);
    showChangeFailure(
      gt`Could not change ${{ device: name }}`,
      await actions.restoreDevice(device.id),
    );
    setBusy(false);
  };

  return (
    <DeviceCodeChoiceRow
      device={device}
      codeRequired={device.codeRequired}
      disabled={busy}
      onChange={(codeRequired) => void change(codeRequired)}
    >
      {device.wrongCodes > 0 ? (
        <p className="text-xs text-warning-foreground">
          {gt`${plural(
            { count: device.wrongCodes },
            {
              one: part`${{ count: device.wrongCodes }} wrong code in the last 30 days`,
              other: part`${{ count: device.wrongCodes }} wrong codes in the last 30 days`,
            },
          )}`}
        </p>
      ) : null}
      {device.stopped ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          <T>Unlocking is turned off for this device after too many wrong codes.</T>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void allowAgain()}>
            <T>Allow unlocking again</T>
          </Button>
        </div>
      ) : null}
    </DeviceCodeChoiceRow>
  );
}
