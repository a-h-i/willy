import { useEffect, useRef, useState } from "react";

export type UnsavedReporter = (unsaved: boolean) => void;

/** Reports `unsaved` to `onUnsavedChange` whenever it changes, and false on unmount. */
export function useReportUnsaved(unsaved: boolean, onUnsavedChange?: UnsavedReporter): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);
}

/** Whether `value` differs from the value last marked saved (at first, the initial one), reported like `useReportUnsaved`. */
export function useUnsaved(value: unknown, onUnsavedChange?: UnsavedReporter) {
  const current = JSON.stringify(value);
  const [baseline, setBaseline] = useState(current);
  const unsaved = current !== baseline;
  useReportUnsaved(unsaved, onUnsavedChange);
  return { unsaved, markSaved: () => setBaseline(current) };
}

/** A reporter per named form, combined: unsaved while any form is. */
export function useUnsavedForms(onUnsavedChange?: UnsavedReporter) {
  const forms = useRef(new Set<string>());
  return (form: string): UnsavedReporter =>
    (unsaved) => {
      if (unsaved) forms.current.add(form);
      else forms.current.delete(form);
      onUnsavedChange?.(forms.current.size > 0);
    };
}
