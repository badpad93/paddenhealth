import { describe, expect, it } from 'vitest';
import { gtinValid, normalizeScan, upcEToUpcA } from '../../web/src/barcode';

describe('camera scan normalisation', () => {
  it('checks GTIN check digits', () => {
    expect(gtinValid('0000000000017')).toBe(true);   // fixture product
    expect(gtinValid('0000000000024')).toBe(true);
    expect(gtinValid('0000000000018')).toBe(false);
    expect(gtinValid('036000291452')).toBe(true);    // UPC-A
    expect(gtinValid('96385074')).toBe(true);        // EAN-8
    expect(gtinValid('12345')).toBe(false);
  });
  it('expands UPC-E to UPC-A', () => {
    expect(upcEToUpcA('04252614')).toBe('042100005264');
    expect(upcEToUpcA('01234565')).toBe('012345000065');
    expect(upcEToUpcA('04252615')).toBeNull();       // bad check digit
  });
  it('accepts only valid product barcodes', () => {
    expect(normalizeScan(' 0000000000017 ', 'ean_13')).toBe('0000000000017');
    expect(normalizeScan('04252614', 'upc_e')).toBe('042100005264');
    expect(normalizeScan('0000000000018', 'ean_13')).toBeNull();
    expect(normalizeScan('https://example.test', 'qr_code')).toBeNull();
  });
});
