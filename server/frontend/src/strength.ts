export const MIN_MASTER_PASSWORD = 12;
/** How much must be left once everything predictable counts as one character. */
const MIN_SURPRISING = 9;

// What people reach for first. Each counts as one character, wherever it stands.
const COMMON = (
  "password passwort passphrase passcode pass master secret admin administrator root user guest login logon welcome letmein " +
  "access changeme default test testing hello iloveyou loveyou love keepwire vault wireguard bitwarden lastpass zoho google " +
  "facebook microsoft windows apple iphone android linux ubuntu server computer internet monkey dragon football baseball " +
  "basketball soccer cricket hockey superman batman starwars pokemon princess sunshine shadow flower cookie chocolate " +
  "summer winter spring autumn january february march april june july august september october november december " +
  "monday tuesday wednesday thursday friday saturday sunday money lucky forever freedom whatever trustno1 " +
  "michael jordan charlie daniel thomas jessica ashley qazwsx zaq1 abc123"
)
  .split(" ")
  .sort((a, b) => b.length - a.length);
const ROWS = ["`1234567890-=", "~!@#$%^&*()_+", "qwertyuiop[]", "asdfghjkl;'", "zxcvbnm,./", "1qaz2wsx3edc4rfv5tgb6yhn7ujm"];

const LOOKS_LIKE: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };
const plain = (s: string) => s.replace(/[013457@$!]/g, (c) => LOOKS_LIKE[c]!);

const follows = (a: string, b: string) =>
  Math.abs(a.codePointAt(0)! - b.codePointAt(0)!) <= 1 ||
  ROWS.some((row) => row.includes(a) && row.includes(b) && Math.abs(row.indexOf(a) - row.indexOf(b)) <= 1);

/** Counts the characters, with every known word, year, repeat and keyboard run as one. */
function surprising(password: string): number {
  let left = password.toLowerCase();
  for (const word of COMMON) {
    // Same length before and after, so a match in the plain form is at the same place here.
    for (let at = plain(left).indexOf(plain(word)); at >= 0; at = plain(left).indexOf(plain(word))) {
      left = `${left.slice(0, at)}\u0000${left.slice(at + word.length)}`;
    }
  }
  left = left.replace(/(?:19|20)\d\d/g, "\u0001").replace(/(.+?)\1+/gsu, "$1");
  const chars = [...left];
  // The second character of a run is still free to choose: it sets the direction.
  return chars.filter((c, i) => i < 2 || !(follows(chars[i - 1]!, c) && follows(chars[i - 2]!, chars[i - 1]!))).length;
}

/** Refuses what is easy to guess. It cannot prove that a password is strong, so it never says so. */
export function passwordHint(password: string): { ok: boolean; text: string } {
  const normal = password.normalize("NFKC");
  const length = [...normal].length;
  if (length < MIN_MASTER_PASSWORD) {
    return { ok: false, text: `At least ${MIN_MASTER_PASSWORD} characters. ${length} so far.` };
  }
  if (surprising(normal) < MIN_SURPRISING) {
    return {
      ok: false,
      text: "Too easy to guess: common words, years, repeats and keyboard patterns barely count. Try four or five random words.",
    };
  }
  if (length < 16) {
    return { ok: true, text: "Long enough to use. Four or five random words would be harder to guess." };
  }
  return { ok: true, text: "Good length. This cannot tell if it is a known phrase or used elsewhere." };
}
