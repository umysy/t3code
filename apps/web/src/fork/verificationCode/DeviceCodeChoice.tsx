import type { VerificationCodeDevice } from "@t3tools/contracts/fork/verificationCode";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "~/components/settings/itemRows";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { cannotEnterCode, deviceDetails } from "./verificationCode.logic";

type Choice = "exempt" | "required";

export function useDeviceName(): (device: VerificationCodeDevice) => string {
  const gt = useGT();
  return ({ client }) =>
    client?.label ??
    ([client?.os, client?.browser].filter(Boolean).join(" · ") || gt`Unknown device`);
}

/** One paired device, and whether it needs a code. */
export function DeviceCodeChoiceRow({
  device,
  codeRequired,
  disabled,
  onChange,
  children,
}: {
  readonly device: VerificationCodeDevice;
  readonly codeRequired: boolean;
  readonly disabled: boolean;
  readonly onChange: (codeRequired: boolean) => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const name = useDeviceName()(device);
  const details = deviceDetails(device);
  const unable = codeRequired ? cannotEnterCode(device) : null;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 data-broadcast-private className="text-sm font-medium text-foreground">
            {name}
          </h3>
          {details && details !== name ? (
            <p data-broadcast-private className="text-xs text-muted-foreground">
              {details}
            </p>
          ) : null}
          {unable === "agents" ? (
            <p className="text-xs text-warning-foreground">
              <T>
                Agents there can’t enter a code. They stay out until you choose “No code needed”.
              </T>
            </p>
          ) : unable === "mobile-app" ? (
            <p className="text-xs text-warning-foreground">
              <T>
                The T3 Code mobile app can’t enter a code. To use it there, choose “No code needed”.
              </T>
            </p>
          ) : null}
          {children}
        </div>
        <Select<Choice>
          value={codeRequired ? "required" : "exempt"}
          disabled={disabled}
          onValueChange={(next) => {
            if (next !== null && (next === "required") !== codeRequired) {
              onChange(next === "required");
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full shrink-0 sm:w-auto"
            aria-label={gt`Verification code for ${{ device: name }}`}
          >
            <SelectValue>
              {(value: Choice) => (value === "required" ? gt`Code required` : gt`No code needed`)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="exempt">
              <T>No code needed</T>
            </SelectItem>
            <SelectItem hideIndicator value="required">
              <T>Code required</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      </div>
    </div>
  );
}
