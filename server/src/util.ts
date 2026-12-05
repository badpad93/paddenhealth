/** RFC 4180 CSV row; also neutralises spreadsheet formula injection in exported cells. */
export function csvRow(cells: unknown[]): string {
  return cells.map((c) => {
    let s = c === null || c === undefined ? '' : String(c);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}
