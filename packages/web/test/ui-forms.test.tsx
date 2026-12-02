import { describe, expect, mock, test } from "bun:test";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Button } from "../src/ui/button";
import { ConfirmDialog } from "../src/ui/confirm-dialog";
import { Field, Form, FormErrors, Textarea, TextInput } from "../src/ui/field";
import { RowCard } from "../src/ui/row-card";
import { Switch } from "../src/ui/switch";

function SwitchHarness({ seen }: { seen: boolean[] }) {
  const [on, setOn] = useState(false);
  return (
    <Switch
      label="Enabled"
      checked={on}
      onCheckedChange={(next) => {
        seen.push(next);
        setOn(next);
      }}
    />
  );
}

function RowHarness() {
  const [open, setOpen] = useState(false);
  return (
    <ul>
      <RowCard name="Acme Co" facts={["every 6 h"]} open={open} onOpenChange={setOpen}>
        <TextInput aria-label="Name" />
      </RowCard>
    </ul>
  );
}

function ConfirmHarness({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Delete</Button>
      <ConfirmDialog
        title="Delete service"
        description="This removes its rules."
        confirmLabel="Delete service"
        danger
        open={open}
        onOpenChange={setOpen}
        onConfirm={onConfirm}
      />
    </>
  );
}

function InvalidHarness() {
  const [bad, setBad] = useState(false);
  return (
    <Form onSubmit={() => setBad(true)}>
      <Field label="Name">
        <TextInput />
      </Field>
      <Field label="Email" error={bad ? "Enter an email." : undefined}>
        <TextInput />
      </Field>
      <Field label="Other" error={bad ? "Enter another." : undefined}>
        <TextInput />
      </Field>
      <Button type="submit">Save</Button>
    </Form>
  );
}

function LateErrorHarness() {
  const [taken, setTaken] = useState(false);
  return (
    <Form
      onSubmit={async () => {
        await Promise.resolve();
        setTaken(true);
      }}
    >
      <Field label="Name">
        <TextInput />
      </Field>
      <Field label="Email" error={taken ? "That email is taken." : undefined}>
        <TextInput />
      </Field>
      <Button type="submit">Save</Button>
    </Form>
  );
}

describe("form primitives", () => {
  test("a field ties its error to the input", () => {
    render(
      <Field label="Rule" help="One per line." error="Enter a rule.">
        <Textarea mono />
      </Field>,
    );

    const input = screen.getByLabelText("Rule");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const described = (input.getAttribute("aria-describedby") ?? "").split(" ");
    const texts = described.map((id) => document.getElementById(id)?.textContent);
    expect(texts).toEqual(["One per line.", "Enter a rule."]);
  });

  test("a field without an error is not invalid", () => {
    render(
      <Field label="Name">
        <TextInput />
      </Field>,
    );
    expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBeNull();
  });

  test("a switch toggles by keyboard and reports the change", async () => {
    const seen: boolean[] = [];
    render(<SwitchHarness seen={seen} />);
    const user = userEvent.setup();

    const toggle = screen.getByRole("switch", { name: "Enabled" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.focus());
    await user.keyboard(" ");
    expect(seen).toEqual([true]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.keyboard(" ");
    expect(seen).toEqual([true, false]);
  });

  test("a row card opens its form and closes it", async () => {
    render(<RowHarness />);
    const user = userEvent.setup();

    expect(screen.queryByLabelText("Name")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Edit Acme Co" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const form = screen.getByLabelText("Name").closest("[id]");
    expect(toggle.getAttribute("aria-controls")).toBe(form?.id ?? null);
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("Name")).toBeNull();
  });

  test("the same errors are announced again on a repeat submit", () => {
    const { rerender } = render(<FormErrors lines={["Enter a name."]} attempt={1} />);
    const alert = screen.getByRole("alert");
    const first = screen.getByText("Enter a name.");
    rerender(<FormErrors lines={["Enter a name."]} attempt={2} />);
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.getByText("Enter a name.")).not.toBe(first);
  });

  test("an error that arrives after the submit settles still gets the focus", async () => {
    render(<LateErrorHarness />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Email")));
  });

  test("submitting a form with errors focuses the first invalid field", async () => {
    render(<InvalidHarness />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Save" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  });

  test("the confirm dialog calls back only on confirm", async () => {
    const onConfirm = mock(() => {});
    render(<ConfirmHarness onConfirm={onConfirm} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete service" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
