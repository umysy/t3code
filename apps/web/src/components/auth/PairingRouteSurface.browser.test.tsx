import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ connect: vi.fn(), submit: vi.fn() }));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => "link-token",
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: state.submit,
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

it("requires an office code even when the URL contains a pairing token", async () => {
  state.submit.mockReset().mockResolvedValue(undefined);
  const authenticated = vi.fn();
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "remote-reachable",
        officeSessionRequired: true,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      }}
      onAuthenticated={authenticated}
    />,
  );
  const code = screen.getByLabelText("Google Authenticator");
  await expect.element(code).toHaveValue("");
  expect(state.submit).not.toHaveBeenCalled();
  await code.fill("123456");
  await screen.getByRole("button", { name: "Continue" }).click();
  await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
  expect(state.submit).toHaveBeenCalledExactlyOnceWith("123456");
});
