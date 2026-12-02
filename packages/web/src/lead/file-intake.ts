import { createContext, type RefObject } from "react";

/** Where the entries panel hands files dropped on it; the bar registers its handler here. */
export const FileIntake = createContext<RefObject<((files: File[]) => void) | null> | null>(null);
