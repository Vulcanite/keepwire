import { useEffect, useMemo, useState } from "react";
import { parseTotp, totpCode } from "../totp.ts";

/** The current code and the seconds it has left. `error` says why the key cannot be used. */
export function useOneTimeCode(key: string): { code: string; left: number; period: number; error: string } {
  const [code, setCode] = useState("");
  const [now, setNow] = useState(Date.now);
  const { totp, error } = useMemo(() => {
    try {
      return { totp: parseTotp(key), error: "" };
    } catch (e) {
      return { totp: null, error: e instanceof Error ? e.message : "This setup key cannot be used" };
    }
  }, [key]);
  const period = totp?.period ?? 30;
  const step = Math.floor(now / 1000 / period);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let current = true;
    setCode("");
    if (totp) void totpCode(totp, step * period * 1000).then((c) => current && setCode(c));
    return () => void (current = false);
  }, [totp, step, period]);

  return { code, left: period - (Math.floor(now / 1000) % period), period, error };
}

/** A live code with a ring that runs out. */
export function OneTimeCode({ value }: { value: string }) {
  const { code, left, period, error } = useOneTimeCode(value);
  if (error) return <span className="error">{error}.</span>;
  const half = Math.ceil(code.length / 2);
  return (
    <span className={left <= 5 ? "otp ending" : "otp"}>
      <span className="mono otp-code">
        {code.slice(0, half)} {code.slice(half)}
      </span>
      <svg className="otp-ring" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="9" pathLength="1" strokeDasharray="1" strokeDashoffset={1 - left / period} />
      </svg>
      <span className="otp-left">{left}s</span>
    </span>
  );
}
