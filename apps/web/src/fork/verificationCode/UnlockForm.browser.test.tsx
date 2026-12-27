import { type VerificationCodeLock } from "@t3tools/contracts/fork/verificationCodeLock";
import { VerificationCodeRefusedError } from "@t3tools/contracts/fork/verificationCode";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { ToastProvider } from "~/components/ui/toast";
import { render } from "../../../test/render";
import { UnlockForm, type UnlockFormProps } from "./UnlockForm";

const NOW = Date.UTC(2027, 0, 1);
const LOCKED = { state: "locked" } as const;
const STOPPED = { state: "stopped" } as const;
const pausedFor = (minutes: number) =>
  ({
    state: "paused",
    until: DateTime.makeUnsafe(NOW + minutes * 60_000),
  }) as const;

const refused = (
  reason: VerificationCodeRefusedError["reason"],
  lock: VerificationCodeLock,
  triesLeft: number,
) => ({ ok: false, error: new VerificationCodeRefusedError({ reason, lock, triesLeft }) }) as const;

async function open(props: Partial<UnlockFormProps>) {
  const unlock = vi.fn<UnlockFormProps["unlock"]>(async () => ({ ok: true, wrongCodes: 0 }));
  const screen = await render(
    <ToastProvider timeout={0}>
      <UnlockForm
        host="My server"
        lock={LOCKED}
        unlock={unlock}
        checkLock={async () => null}
        {...props}
      />
    </ToastProvider>,
  );
  return { screen, unlock, [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose]() };
}

const code = () => page.getByRole("textbox", { name: "6-digit code" });
const alert = () => page.getByRole("alert");

it("counts down the tries, and tells about wrong codes someone else entered", async () => {
  const unlock = vi
    .fn<UnlockFormProps["unlock"]>()
    .mockResolvedValueOnce(refused("wrong_code", LOCKED, 1))
    .mockResolvedValueOnce(refused("code_already_used", LOCKED, 1))
    .mockResolvedValueOnce({ ok: true, wrongCodes: 3 });
  await using _view = await open({ unlock });

  await expect.element(code()).toHaveFocus();
  await userEvent.keyboard("000 000{Enter}");
  await expect.element(alert()).toHaveTextContent("Wrong code. 1 try left.");
  await expect.element(code()).toHaveValue("");
  await expect.element(code()).toHaveFocus();
  await userEvent.keyboard("111111{Enter}");
  await expect
    .element(alert())
    .toHaveTextContent("This code was already used. Wait for a new one.");
  await userEvent.keyboard("222222{Enter}");
  await expect
    .element(page.getByText("2 wrong codes were entered since you last unlocked."))
    .toBeVisible();
  expect(unlock.mock.calls).toEqual([["000000"], ["111111"], ["222222"]]);
});

it("does not warn about the person's own typos", async () => {
  const unlock = vi
    .fn<UnlockFormProps["unlock"]>()
    .mockResolvedValueOnce(refused("wrong_code", LOCKED, 4))
    .mockResolvedValueOnce({ ok: true, wrongCodes: 1 });
  await using _view = await open({ unlock });
  await code().fill("000000");
  await userEvent.keyboard("{Enter}");
  await expect.element(alert()).toHaveTextContent("Wrong code. 4 tries left.");
  await code().fill("123456");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(2));
  await expect.element(alert()).not.toBeInTheDocument();
  await expect
    .element(page.getByText("since you last unlocked", { exact: false }))
    .not.toBeInTheDocument();
});

it("waits out a pause", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
  await using view = await open({
    unlock: async () => refused("wrong_code", pausedFor(4.5), 0),
  });
  await code().fill("000000");
  await userEvent.keyboard("{Enter}");
  await expect.element(alert()).toHaveTextContent("Too many wrong codes. Try again in 5 minutes.");
  await expect.element(code()).toBeDisabled();

  await view.screen.rerender(
    <UnlockForm
      key="later"
      host="My server"
      lock={pausedFor(-1)}
      unlock={view.unlock}
      checkLock={async () => null}
    />,
  );
  await expect.element(code()).toBeEnabled();
  await expect.element(alert()).not.toBeInTheDocument();
});

it("sends the person to the host once unlocking is turned off", async () => {
  const checkLock = vi
    .fn<UnlockFormProps["checkLock"]>()
    .mockResolvedValueOnce(STOPPED)
    .mockResolvedValueOnce(LOCKED);
  await using _view = await open({ lock: STOPPED, checkLock });
  const explanation = page.getByText(
    "Unlocking is turned off for this device after too many wrong codes. Open T3 Code on My server to turn it back on.",
  );
  const again = page.getByRole("button", { name: "Check again" });
  await expect.element(explanation).toBeVisible();
  await expect.element(code()).not.toBeInTheDocument();
  await again.click();
  await vi.waitFor(() => expect(checkLock).toHaveBeenCalledOnce());
  await expect.element(explanation).toBeVisible();
  await again.click();
  await expect.element(code()).toBeEnabled();
});
