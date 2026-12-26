export interface CsvRow {
  /** Line in the file where the row starts, from 1. */
  line: number;
  fields: string[];
}

/** RFC 4180 parser. Quoted fields may hold commas, quotes ("") and line breaks. Blank lines are dropped. */
export function parseCsv(input: string): CsvRow[] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 1;

  const endRow = () => {
    fields.push(field);
    if (fields.length > 1 || field !== "") rows.push({ line: rowLine, fields });
    fields = [];
    field = "";
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const newline = c === "\n" || (c === "\r" && text[i + 1] !== "\n");
    if (newline) line++;

    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && field === "") {
      quoted = true;
      quoteLine = line;
    } else if (c === ",") {
      fields.push(field);
      field = "";
    } else if (newline) {
      endRow();
      rowLine = line;
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (quoted) throw new Error(`The file is damaged: a quote opened on line ${quoteLine} is never closed.`);
  if (field !== "" || fields.length > 0) endRow();
  return rows;
}
