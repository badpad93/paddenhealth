-- Milestone 6: medication lists, effective-dated schedules, reminders, refills, history; result attachments.
CREATE TABLE medications (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id       uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id         uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name               text NOT NULL,
  strength           text,
  form               text,
  instructions       text,           -- clinician's directions, verbatim
  prescriber         text,
  pharmacy           text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','stopped')),
  started_on         date,
  stopped_on         date,
  refills_remaining  integer,
  supply_days        integer,        -- days one fill lasts
  last_filled_on     date,
  next_refill_due    date,
  source_visit_item_id uuid REFERENCES visit_items(id) ON DELETE SET NULL,
  version            integer NOT NULL DEFAULT 1,
  created_by         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX medications_profile ON medications(profile_id, status);

-- Schedule revisions never overwrite each other: a change closes the previous revision the day before it takes effect.
CREATE TABLE medication_schedules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  medication_id      uuid NOT NULL REFERENCES medications(id) ON DELETE CASCADE,
  effective_from     date NOT NULL,
  effective_to       date,
  dose               text NOT NULL,
  times              text[] NOT NULL,          -- local HH:mm
  days_of_week       integer[],                -- 1=Mon..7=Sun; null = every day
  reminders          boolean NOT NULL DEFAULT true,
  reminder_event_ids uuid[] NOT NULL DEFAULT '{}',
  reason             text,
  source_visit_item_id uuid REFERENCES visit_items(id) ON DELETE SET NULL,
  created_by         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX medication_schedules_med ON medication_schedules(medication_id, effective_from);

CREATE TABLE medication_history (
  id             bigserial PRIMARY KEY,
  medication_id  uuid NOT NULL REFERENCES medications(id) ON DELETE CASCADE,
  kind           text NOT NULL,   -- started | schedule_changed | refilled | stopped | prescription_applied | edited
  detail         jsonb NOT NULL DEFAULT '{}',
  visit_item_id  uuid REFERENCES visit_items(id) ON DELETE SET NULL,
  actor_profile  uuid REFERENCES profiles(id) ON DELETE SET NULL,
  at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX medication_history_med ON medication_history(medication_id, at);

-- A result (or any item) can point at the files that support it; files may arrive days after the visit.
ALTER TABLE attachments ADD COLUMN visit_item_id uuid REFERENCES visit_items(id) ON DELETE SET NULL;
