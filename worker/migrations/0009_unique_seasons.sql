-- Keep the earliest copy of each exact rule, including global seasons.
DELETE FROM seasons WHERE id NOT IN (
  SELECT MIN(id) FROM seasons
  GROUP BY apartment_id, name, start_date, end_date, multiplier, override_rate, priority
);

-- SQLite treats NULLs as distinct in unique indexes. Empty text cannot
-- collide with the integer apartment IDs or integer override rates.
CREATE UNIQUE INDEX idx_seasons_rule ON seasons (
  IFNULL(apartment_id, ''), name, start_date, end_date,
  multiplier, IFNULL(override_rate, ''), priority
);
