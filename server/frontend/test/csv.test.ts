import { expect, test } from "vitest";
import { parseCsv } from "../src/csv.ts";

const fields = (text: string) => parseCsv(text).map((r) => r.fields);

test("plain rows with any line ending", () => {
  expect(fields("a,b\nc,d")).toEqual([["a", "b"], ["c", "d"]]);
  expect(fields("a,b\r\nc,d\r\n")).toEqual([["a", "b"], ["c", "d"]]);
  expect(fields("a,b\rc,d\r")).toEqual([["a", "b"], ["c", "d"]]);
});

test("quotes protect commas, quotes and line breaks", () => {
  expect(fields('"a,1","say ""hi""","x\r\ny"\nnext,,')).toEqual([["a,1", 'say "hi"', "x\r\ny"], ["next", "", ""]]);
  expect(fields('"","""",z')).toEqual([["", '"', "z"]]);
});

test("a quote inside an unquoted field is an ordinary character", () => {
  expect(fields('pa"ss,"b"')).toEqual([['pa"ss', "b"]]);
});

test("drops the byte order mark and blank lines, keeps spaces", () => {
  expect(fields("\uFEFFname,url\n\n a , b \n\n")).toEqual([["name", "url"], [" a ", " b "]]);
});

test("reports the line where each row starts", () => {
  expect(parseCsv('h\n"a\nb"\nc').map((r) => r.line)).toEqual([1, 2, 4]);
});

test("refuses a quote that is never closed", () => {
  expect(() => parseCsv('a,b\nc,"d\ne')).toThrow("opened on line 2");
});
