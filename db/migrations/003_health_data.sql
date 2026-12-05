-- Milestone 3: health measurements, HealthKit device connections and checkpoints, spreadsheet imports.

-- A phone connection is bound to its owner's profile when created, after the owner acknowledges admin visibility.
CREATE TABLE device_connections (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id             uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  owner_profile_id         uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  platform                 text NOT NULL DEFAULT 'ios',
  device_name              text NOT NULL,
  simulated                boolean NOT NULL DEFAULT false,   -- fixture/simulator uploads are labeled as such
  admin_visibility_ack_at  timestamptz NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  revoked_at               timestamptz
);

-- Every health datum: quantities, categories, workouts and complex records. Original units, timestamps,
-- source and identifiers are preserved.
CREATE TABLE measurements (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id          uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id            uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  metric                text NOT NULL,            -- e.g. HKQuantityTypeIdentifierBodyMass
  kind                  text NOT NULL CHECK (kind IN ('quantity','category','workout','record')),
  value                 double precision,
  unit                  text,
  value_text            text,                     -- category value or textual result
  payload               jsonb,                    -- complex records (workouts, correlations, ECG summaries...)
  start_at              timestamptz NOT NULL,
  end_at                timestamptz NOT NULL,
  source_name           text,
  source_bundle         text,
  origin                text NOT NULL CHECK (origin IN ('healthkit','apple_export','csv','xlsx','manual')),
  device_connection_id  uuid REFERENCES device_connections(id) ON DELETE SET NULL,
  external_id           text,                     -- e.g. HealthKit sample UUID, spreadsheet source_id
  dedupe_key            text NOT NULL,            -- identity of this reading (exact re-imports collide)
  content_key           text NOT NULL,            -- metric|time|value|unit|source fingerprint (cross-origin overlap)
  change_set_id         uuid REFERENCES change_sets(id) ON DELETE SET NULL,
  version               integer NOT NULL DEFAULT 1,
  deleted_at            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_id, dedupe_key)
);
CREATE INDEX measurements_series ON measurements(profile_id, metric, start_at) WHERE deleted_at IS NULL;
CREATE INDEX measurements_content ON measurements(profile_id, content_key);
CREATE INDEX measurements_change_set ON measurements(change_set_id);

-- Per person, per device, per type checkpoint. The anchor advances in the same transaction that stores samples.
CREATE TABLE healthkit_checkpoints (
  device_connection_id  uuid NOT NULL REFERENCES device_connections(id) ON DELETE CASCADE,
  type_identifier       text NOT NULL,
  profile_id            uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  anchor                text,
  backfill_complete     boolean NOT NULL DEFAULT false,
  received_count        bigint NOT NULL DEFAULT 0,
  latest_sample_at      timestamptz,
  last_checked_at       timestamptz,    -- device reported it queried HealthKit
  last_success_at       timestamptz,    -- server durably stored a batch
  pending_uploads       integer NOT NULL DEFAULT 0,
  last_error            text,
  PRIMARY KEY (device_connection_id, type_identifier)
);

CREATE TABLE import_previews (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  created_by    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  profile_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  origin        text NOT NULL,
  filename      text NOT NULL,
  file_sha256   text NOT NULL,
  rows          jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  committed_change_set uuid REFERENCES change_sets(id) ON DELETE SET NULL
);
