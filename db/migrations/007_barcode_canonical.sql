-- Store UPC-A barcodes in their EAN-13 form (leading 0) so typed, UPC-A-scanned and EAN-13-scanned codes match.
CREATE FUNCTION pg_temp.valid_upca(code text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT code ~ '^\d{12}$' AND
    (10 - (SELECT sum(substr(code, i, 1)::int * CASE WHEN i % 2 = 1 THEN 3 ELSE 1 END) FROM generate_series(1, 11) i) % 10) % 10
      = substr(code, 12, 1)::int
$$;

UPDATE foods SET barcode = '0' || barcode WHERE pg_temp.valid_upca(barcode);

-- Where both forms are cached, keep the EAN-13 row (a household correction wins over a provider result).
DELETE FROM barcode_cache c USING barcode_cache e
  WHERE pg_temp.valid_upca(c.barcode) AND e.household_id = c.household_id AND e.barcode = '0' || c.barcode
    AND NOT (c.status = 'corrected' AND e.status <> 'corrected');
DELETE FROM barcode_cache e USING barcode_cache c
  WHERE pg_temp.valid_upca(c.barcode) AND e.household_id = c.household_id AND e.barcode = '0' || c.barcode;
UPDATE barcode_cache SET barcode = '0' || barcode WHERE pg_temp.valid_upca(barcode);
