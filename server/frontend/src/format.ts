import { ApiError } from "@keepwire/shared";

export const errorText = (e: unknown): string => {
  if (e instanceof ApiError && e.code === "network") return `${e.message}.`;
  return e instanceof Error ? e.message : String(e);
};

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Shown in the list of signed-in devices. */
export function deviceName(ua = navigator.userAgent): string {
  const find = (list: [RegExp, string][], other: string) => list.find(([re]) => re.test(ua))?.[1] ?? other;
  const browser = find(
    [
      [/Edg/, "Edge"],
      [/Firefox|FxiOS/, "Firefox"],
      [/Chrome|CriOS/, "Chrome"],
      [/Safari/, "Safari"],
    ],
    "Browser",
  );
  const system = find(
    [
      [/iPhone/, "iPhone"],
      [/iPad/, "iPad"],
      [/Android/, "Android"],
      [/Windows/, "Windows"],
      [/Mac/, "Mac"],
      [/Linux/, "Linux"],
    ],
    "unknown system",
  );
  return `${browser} on ${system}`;
}
