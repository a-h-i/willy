import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JobsScreen } from "../src/routes/jobs";
import { renderWithClient, reply } from "./helpers";

describe("jobs screen", () => {
  test("Send ping enqueues a ping and refetches the list", async () => {
    const list = mock(async () => reply(200, []));
    const ping = mock(async () => reply(201, { id: "x" }));
    renderWithClient(<JobsScreen />, { jobs: { $get: list, ping: { $post: ping } } });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Send ping" }));

    await waitFor(() => expect(list.mock.calls.length).toBe(2));
    expect(ping).toHaveBeenCalledWith({ json: { message: "ping" } });
  });

  test("the list refreshes on its own", async () => {
    const list = mock(async () => reply(200, []));
    renderWithClient(<JobsScreen />, { jobs: { $get: list, ping: { $post: mock() } } });

    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1), { timeout: 4000 });
  });
});
