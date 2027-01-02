CREATE FUNCTION public.checked_settlement_atoms(p_atoms text, p_limit bigint) RETURNS text
  LANGUAGE plpgsql IMMUTABLE STRICT
  AS $$
BEGIN
  IF NULLIF(p_atoms, '')::bigint > p_limit THEN
    RAISE EXCEPTION 'SETTLE_FALLBACK' USING ERRCODE = 'P0001';
  END IF;
  RETURN p_atoms;
END;
$$;
