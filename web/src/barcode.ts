// Barcode helpers shared by the camera scanner. Pure functions: no browser APIs.

/** GTIN check digit (UPC-A, EAN-8, EAN-13, GTIN-14): weights 3,1,3,1… from the right, excluding the check digit. */
export function gtinValid(code: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** Expand an 8-digit UPC-E (number system 0 or 1) to its 12-digit UPC-A form, which food databases index. */
export function upcEToUpcA(upce: string): string | null {
  if (!/^[01]\d{7}$/.test(upce)) return null;
  const ns = upce[0], d = upce.slice(1, 7), check = upce[7];
  const last = d[5];
  let body: string;
  if (last <= '2') body = d.slice(0, 2) + last + '0000' + d.slice(2, 5);
  else if (last === '3') body = d.slice(0, 3) + '00000' + d.slice(3, 5);
  else if (last === '4') body = d.slice(0, 4) + '00000' + d[4];
  else body = d.slice(0, 5) + '0000' + last;
  const upca = ns + body + check;
  return gtinValid(upca) ? upca : null;
}

export type ScanFormat = 'ean_13' | 'ean_8' | 'upc_a' | 'upc_e' | string;

/** Turn a raw scanner result into the number to look up, or null if it is not a valid product barcode. */
export function normalizeScan(raw: string, format: ScanFormat): string | null {
  const code = raw.trim();
  if (!/^\d+$/.test(code)) return null;
  if (format === 'upc_e') return upcEToUpcA(code);
  return gtinValid(code) ? code : null;
}

/**
 * The form a barcode is stored and looked up under: a valid 12-digit UPC-A becomes its 13-digit EAN-13
 * (leading 0), so a typed UPC, a scanner's UPC-A reading and an EAN-13 reading of the same pack all match.
 */
export function canonicalBarcode(code: string): string {
  const c = code.trim();
  return /^\d{12}$/.test(c) && gtinValid(c) ? `0${c}` : c;
}
