/** Digits and symbols are coloured so that a password can be read out or typed without mistakes. */
export const PasswordText = ({ value }: { value: string }) => (
  <span className="mono secret">
    {(value.match(/\d+|\p{L}+|[^\d\p{L}]+/gu) ?? []).map((part, i) => (
      <span key={i} className={/\d/.test(part) ? "digit" : /\p{L}/u.test(part) ? undefined : "symbol"}>
        {part}
      </span>
    ))}
  </span>
);
