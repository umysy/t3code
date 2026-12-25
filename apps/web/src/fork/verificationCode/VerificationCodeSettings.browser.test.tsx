import {
  type VerificationCodeDevice,
  VerificationCodeDeviceId,
  type VerificationCodeSettings as Settings,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { render } from "../../../test/render";
import {
  type VerificationCodeActions,
  VerificationCodeSettingsView,
} from "./VerificationCodeSettings";

const device = (id: string, changes: Partial<VerificationCodeDevice>): VerificationCodeDevice => ({
  id: VerificationCodeDeviceId.make(id),
  linkedEnvironment: false,
  codeRequired: false,
  stopped: false,
  wrongCodes: 0,
  ...changes,
});
const phone = device("phone", { client: { label: "My phone", deviceType: "mobile" } });
const officePc = device("office", { client: { label: "Office PC", deviceType: "desktop" } });

const WRONG_CODE = "That code doesn’t match. Enter the one the app shows now.";
const done = { ok: true, value: null } as const;

async function open(settings: Partial<Settings>) {
  const actions = {
    enroll: vi.fn<VerificationCodeActions["enroll"]>(async () => ({
      ok: true,
      value: { enrollmentId: "new", secret: Redacted.make("ABCDEFGH234567") },
    })),
    confirm: vi.fn<VerificationCodeActions["confirm"]>(async ({ code }) =>
      code === "123456" ? done : { ok: false, refusal: "wrong_code", message: WRONG_CODE },
    ),
    turnOff: vi.fn(async () => done),
    setDevice: vi.fn(async () => done),
    setReconnectMinutes: vi.fn(async () => done),
    restoreDevice: vi.fn(async () => done),
  } satisfies VerificationCodeActions;
  const screen = await render(
    <>
      <VerificationCodeSettingsView
        host="My server"
        settings={{ enabled: false, legacyOfficeMode: false, ...settings }}
        actions={actions}
      />
      <ConfirmDialogHost />
    </>,
  );
  return { actions, screen, [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose]() };
}

const theSwitch = () => page.getByRole("switch", { name: "Require verification code" });
const choiceFor = (name: string) =>
  page.getByRole("combobox", { name: `Verification code for ${name}` });

it("turns on once a code from the app is right, with phones let in", async () => {
  await using view = await open({ devices: [phone, officePc] });
  const { enroll, confirm } = view.actions;

  await theSwitch().click();
  await expect.element(choiceFor("My phone")).toHaveTextContent("No code needed");
  await expect.element(choiceFor("Office PC")).toHaveTextContent("Code required");
  expect(enroll).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Continue" }).click();

  await expect.element(page.getByText("ABCD EFGH 2345 67")).toBeVisible();
  const code = page.getByRole("textbox", { name: "6-digit code for My server" });
  await expect.element(code).toHaveFocus();
  await userEvent.keyboard("000 000{Enter}");
  await expect.element(page.getByRole("alert")).toHaveTextContent(WRONG_CODE);
  await expect.element(code).toHaveValue("");
  await code.fill("123456");
  await page.getByRole("button", { name: "Turn on" }).click();

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(confirm.mock.calls.map(([input]) => input)).toEqual([
    { enrollmentId: "new", code: "000000", exemptDevices: [phone.id] },
    { enrollmentId: "new", code: "123456", exemptDevices: [phone.id] },
  ]);
});

it("replaces the authenticator app without touching who needs a code", async () => {
  await using view = await open({ enabled: true, devices: [officePc] });
  await page.getByRole("button", { name: "Set up again" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("textbox", { name: "6-digit code for My server" }).fill("123456");
  await page.getByRole("button", { name: "Use this app" }).click();
  await vi.waitFor(() =>
    expect(view.actions.confirm).toHaveBeenCalledExactlyOnceWith({
      enrollmentId: "new",
      code: "123456",
    }),
  );
});

it("says that it removes the protection before it does", async () => {
  await using view = await open({
    enabled: true,
    devices: [{ ...officePc, codeRequired: true }],
  });
  const { turnOff, setDevice } = view.actions;
  const answer = async (name: "Cancel" | "Confirm") => {
    const question = page.getByRole("alertdialog");
    await expect.element(question).toBeVisible();
    expect(question.element().textContent).toContain("This removes the protection");
    await question.getByRole("button", { name }).click();
    await expect.element(question).not.toBeInTheDocument();
  };

  await choiceFor("Office PC").click();
  await page.getByRole("option", { name: "No code needed" }).click();
  await answer("Cancel");
  await theSwitch().click();
  await answer("Cancel");
  expect(setDevice).not.toHaveBeenCalled();
  expect(turnOff).not.toHaveBeenCalled();

  await theSwitch().click();
  await answer("Confirm");
  await vi.waitFor(() => expect(turnOff).toHaveBeenCalledTimes(1));
});

it("asks nothing before it protects more or lets a stopped device try again", async () => {
  await using view = await open({
    enabled: true,
    devices: [phone, { ...officePc, codeRequired: true, stopped: true, wrongCodes: 50 }],
  });
  const { setDevice, restoreDevice } = view.actions;
  await expect.element(page.getByText("50 wrong codes in the last 30 days")).toBeVisible();

  await choiceFor("My phone").click();
  await page.getByRole("option", { name: "Code required" }).click();
  await vi.waitFor(() =>
    expect(setDevice).toHaveBeenCalledExactlyOnceWith({ id: phone.id, codeRequired: true }),
  );
  await page.getByRole("button", { name: "Allow unlocking again" }).click();
  await vi.waitFor(() => expect(restoreDevice).toHaveBeenCalledExactlyOnceWith(officePc.id));
});

it("changes how long a dropped device may take to come back", async () => {
  await using view = await open({ enabled: true, devices: [], reconnectMinutes: 2 });
  const time = page.getByRole("combobox", { name: "Time to reconnect" });
  await expect.element(time).toHaveTextContent("2 minutes");
  await time.click();
  await page.getByRole("option", { name: "5 minutes" }).click();
  await vi.waitFor(() =>
    expect(view.actions.setReconnectMinutes).toHaveBeenCalledExactlyOnceWith(5),
  );
});

it("shows other devices the state, and where to change it", async () => {
  await using view = await open({ enabled: true, legacyOfficeMode: true });
  await expect.element(theSwitch()).toBeChecked();
  await expect.element(theSwitch()).toBeDisabled();
  await expect.element(page.getByText("To change this, open T3 Code on My server.")).toBeVisible();
  expect(view.screen.container.textContent).not.toContain("old office mode");
});

it("tells people whose old office mode stopped working", async () => {
  await using _view = await open({ legacyOfficeMode: true, devices: [] });
  await expect
    .element(
      page.getByText(
        "Your old office mode settings no longer work. Turn on “Require verification code” here.",
      ),
    )
    .toBeVisible();
});
