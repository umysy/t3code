import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQueryData } from "~/state/query";
import { verificationCodeEnvironment } from "./state";
import { showChangeFailure, useVerificationCodeCommand } from "./useVerificationCodeCommand";

type Choice = "exempt" | "required";

/** Whether this window decides, for new devices, if they need a code. */
function useDecidesForNewDevices(environmentId: EnvironmentId): boolean {
  const settings = useEnvironmentQueryData(
    verificationCodeEnvironment.settings({ environmentId, input: null }),
  );
  return settings?.enabled === true && settings.devices !== undefined;
}

/** The question a new pairing link has to answer while the environment requires codes. */
export function usePairingLinkCodeChoice(
  environmentId: EnvironmentId,
  disabled: boolean,
): {
  readonly field: ReactNode;
  readonly unanswered: boolean;
  readonly reset: () => void;
  readonly apply: (credential: string) => Promise<void>;
} {
  const gt = useGT();
  const labelId = useId();
  const asks = useDecidesForNewDevices(environmentId);
  const host = useEnvironment(environmentId)?.label ?? "";
  const exemptPairing = useVerificationCodeCommand(verificationCodeEnvironment.exemptPairing, host);
  const [choice, setChoice] = useState<Choice | null>(null);
  return {
    unanswered: asks && choice === null,
    reset: () => setChoice(null),
    apply: async (credential) => {
      if (!asks || choice !== "exempt") return;
      showChangeFailure(
        gt`The device will need a verification code`,
        await exemptPairing({ environmentId, input: credential }),
      );
    },
    field: asks ? (
      <section className="space-y-2">
        <h3 id={labelId} className="text-xs font-medium text-foreground">
          <T>Does this device need a verification code?</T>
        </h3>
        <RadioGroup
          aria-labelledby={labelId}
          value={choice}
          disabled={disabled}
          onValueChange={(next) => setChoice(next as Choice)}
        >
          <label className="flex items-start gap-3 text-xs">
            <Radio value="exempt" />
            <span className="min-w-0">
              <span className="block font-medium text-foreground">
                <T>No code needed</T>
              </span>
              <span className="block text-muted-foreground">
                <T>For your phone, or a computer only you use.</T>
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-xs">
            <Radio value="required" />
            <span className="min-w-0">
              <span className="block font-medium text-foreground">
                <T>Code required</T>
              </span>
              <span className="block text-muted-foreground">
                <T>For a computer other people can get to.</T>
              </span>
            </span>
          </label>
        </RadioGroup>
      </section>
    ) : null,
  };
}

/** Approves a T3 Connect device, and asks whether it needs a code while the environment requires them. */
export function ApproveConnectDeviceButton({
  environmentId,
  connectCode,
  disabled,
  onApprove,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly connectCode: string;
  readonly disabled: boolean;
  readonly onApprove: (afterApproval?: () => Promise<void>) => Promise<void>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const asks = useDecidesForNewDevices(environmentId);
  const host = useEnvironment(environmentId)?.label ?? "";
  const exempt = useVerificationCodeCommand(verificationCodeEnvironment.exemptConnectDevice, host);
  if (!asks) {
    return (
      <Button size="xs" disabled={disabled} onClick={() => void onApprove()}>
        {children}
      </Button>
    );
  }
  const approveWithoutCode = () =>
    onApprove(async () => {
      showChangeFailure(
        gt`The device will need a verification code`,
        await exempt({ environmentId, input: connectCode }),
      );
    });
  return (
    <Menu>
      <MenuTrigger render={<Button size="xs" disabled={disabled} />}>{children}</MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => void approveWithoutCode()}>
          <T>No code needed</T>
        </MenuItem>
        <MenuItem onClick={() => void onApprove()}>
          <T>Code required</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
