-- Use the admin API's key order for the supported numeric parameters.
-- Leave any legacy payload with extra fields or other types intact.
UPDATE promotions
SET params_json = CASE WHEN json_type(params_json, '$.min_nights') IS NULL
  THEN json_object('percent', json_extract(params_json, '$.percent'))
  ELSE json_object('min_nights', json_extract(params_json, '$.min_nights'),
                   'percent', json_extract(params_json, '$.percent'))
END
WHERE CASE WHEN json_valid(params_json) THEN
  json_remove(params_json, '$.min_nights', '$.percent') = '{}'
  AND json_type(params_json, '$.percent') IN ('integer', 'real')
  AND coalesce(json_type(params_json, '$.min_nights'), 'integer') = 'integer'
END;

-- If copies were toggled separately, retain the first enabled copy so the
-- discount remains available. If all are disabled, retain the first one.
DELETE FROM promotions WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (
      PARTITION BY apartment_id, kind, params_json, stackable
      ORDER BY active DESC, id
    ) AS copy_number
    FROM promotions
  ) WHERE copy_number > 1
);

CREATE UNIQUE INDEX idx_promotions_rule ON promotions (
  ifnull(apartment_id, ''), kind, params_json, stackable
);
