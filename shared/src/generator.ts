export interface GeneratorOptions {
  length: number; // 8 to 128
  lower: boolean;
  upper: boolean;
  digits: boolean;
  symbols: boolean;
  /** Leave out characters that look alike: I l 1 O 0 o */
  avoidLookalikes: boolean;
}

export const defaultGenerator: GeneratorOptions = {
  length: 20,
  lower: true,
  upper: true,
  digits: true,
  symbols: true,
  avoidLookalikes: true,
};

const SETS = {
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digits: "0123456789",
  symbols: "!@#$%^&*()-_=+[]{};:,.?",
} as const;

/** Uniform integer below n (n at most 256). Rejection sampling avoids modulo bias. */
function below(n: number): number {
  const limit = 256 - (256 % n);
  const b = new Uint8Array(1);
  do crypto.getRandomValues(b);
  while (b[0]! >= limit);
  return b[0]! % n;
}

export function generatePassword(o: GeneratorOptions): string {
  const sets = (Object.keys(SETS) as (keyof typeof SETS)[])
    .filter((k) => o[k])
    .map((k) => (o.avoidLookalikes ? SETS[k].replace(/[Il1O0o]/g, "") : SETS[k]));
  if (sets.length === 0) throw new Error("Choose at least one kind of character");
  if (!Number.isInteger(o.length) || o.length < 8 || o.length > 128) throw new Error("Length must be 8 to 128");
  const all = sets.join("");
  // Retry until every chosen kind appears. Placing one of each by hand would skew the result.
  for (;;) {
    const s = Array.from({ length: o.length }, () => all[below(all.length)]!).join("");
    if (sets.every((set) => [...s].some((c) => set.includes(c)))) return s;
  }
}
