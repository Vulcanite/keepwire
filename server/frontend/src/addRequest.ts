import { useSyncExternalStore } from "react";

/** A new item that the extension's popup asked for. Kept in this variable and nowhere else. */
export interface AddRequest {
  /** The site's address, or empty. */
  url: string;
  /** From the popup's generator, or empty. */
  password: string;
}
let adding: AddRequest | null = null;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useAddRequest = () => useSyncExternalStore(subscribe, () => adding);

export function setAddRequest(request: AddRequest | null) {
  adding = request;
  for (const listener of listeners) listener();
}
