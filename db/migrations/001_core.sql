-- Milestone 1: accounts, households, profiles, grants, master calendar, visits, attachments,
-- durable change history.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE households (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Sign-in accounts are separate from family profiles.
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  password_hash  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,           -- sha256 of the bearer/cookie token; raw token never stored
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  client       text NOT NULL DEFAULT 'web'  -- web | ios
);

-- A family profile. Adults may be linked to one sign-in account; managed (child) profiles have none.
CREATE TABLE profiles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  display_name  text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('adult','managed')),
  role          text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  user_id       uuid UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  time_zone     text NOT NULL DEFAULT 'America/New_York',
  birth_date    date,
  color         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'adult' OR user_id IS NULL),
  CHECK (kind = 'adult' OR role = 'member')
);
CREATE INDEX profiles_household ON profiles(household_id);

-- Pending invitations let the admin create an adult profile before the adult has an account.
CREATE TABLE invitations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  code_hash     text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  accepted_at   timestamptz
);

-- Access grants: grantee may view/edit the subject's records in a category.
-- Categories: calendar, availability, visits, medications, measurements, fitness, nutrition, '*'.
CREATE TABLE access_grants (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id        uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  grantee_profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  subject_profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  category            text NOT NULL,
  level               text NOT NULL CHECK (level IN ('view','edit')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (grantee_profile_id, subject_profile_id, category)
);

-- Master calendar. One row per event; recurring series are a master row with an RRULE plus
-- override rows (series_id + original_start) for one-occurrence exceptions.
CREATE TABLE events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id        uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  type                text NOT NULL CHECK (type IN ('work','appointment','workout','meal','medication','task','other')),
  title               text NOT NULL,
  location            text,
  start_at            timestamptz NOT NULL,
  end_at              timestamptz NOT NULL,
  time_zone           text NOT NULL,
  all_day             boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  -- clinical subject (e.g. the patient of an appointment); attendees live in event_participants
  subject_profile_id  uuid REFERENCES profiles(id) ON DELETE CASCADE,
  flexibility         text NOT NULL CHECK (flexibility IN ('fixed','flexible')),
  flex_window         text CHECK (flex_window IN ('same_day','week','custom')),
  flex_start          date,
  flex_end            date,
  rrule               text,                 -- RFC 5545 RRULE without DTSTART, expanded in time_zone
  series_id           uuid REFERENCES events(id) ON DELETE CASCADE,
  original_start      timestamptz,          -- for override rows: occurrence start in the series
  source              text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','planner','google','import')),
  manual_override     boolean NOT NULL DEFAULT false,  -- planner must not move this
  locked              boolean NOT NULL DEFAULT false,  -- e.g. manually locked meal
  completed_at        timestamptz,
  notes               text,
  version             integer NOT NULL DEFAULT 1,
  created_by          uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at >= start_at),
  CHECK ((series_id IS NULL) = (original_start IS NULL)),
  CHECK (series_id IS NULL OR rrule IS NULL)
);
CREATE INDEX events_household_time ON events(household_id, start_at);
CREATE INDEX events_series ON events(series_id);
CREATE UNIQUE INDEX events_override_unique ON events(series_id, original_start) WHERE series_id IS NOT NULL;

CREATE TABLE event_participants (
  event_id    uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'attendee' CHECK (role IN ('subject','attendee')),
  PRIMARY KEY (event_id, profile_id)
);
CREATE INDEX event_participants_profile ON event_participants(profile_id);

CREATE TABLE saved_views (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name        text NOT NULL,
  person_ids  uuid[] NOT NULL DEFAULT '{}',
  types       text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Clinical visit, owned by the patient's profile. Survives cancellation of its calendar event.
CREATE TABLE visits (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id         uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  subject_profile_id   uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id             uuid UNIQUE REFERENCES events(id) ON DELETE SET NULL,
  provider             text,
  specialty            text,
  location             text,
  scheduled_start      timestamptz,
  status               text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','completed','cancelled')),
  follow_up_of         uuid REFERENCES visits(id) ON DELETE SET NULL,
  version              integer NOT NULL DEFAULT 1,
  created_by           uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX visits_subject ON visits(subject_profile_id, scheduled_start);

-- Everything captured about a visit. `origin` distinguishes clinician-provided content from family notes.
CREATE TABLE visit_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visit_id    uuid NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('question','note','diagnosis','instruction','referral','order','result','prescription','reminder')),
  origin      text NOT NULL DEFAULT 'family' CHECK (origin IN ('family','clinician')),
  body        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  status      text,               -- e.g. prescription: proposed | applied | dismissed; question: open | answered
  created_by  uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX visit_items_visit ON visit_items(visit_id);

CREATE TABLE visit_tasks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visit_id          uuid NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  title             text NOT NULL,
  owner_profile_id  uuid REFERENCES profiles(id) ON DELETE SET NULL,
  due_date          date,
  completed_at      timestamptz,
  event_id          uuid REFERENCES events(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Original documents. Bytes live in private object storage, encrypted; only metadata here.
CREATE TABLE attachments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id        uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  subject_profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  category            text NOT NULL DEFAULT 'visits',
  visit_id            uuid REFERENCES visits(id) ON DELETE SET NULL,
  filename            text NOT NULL,
  content_type        text NOT NULL,
  size_bytes          bigint NOT NULL,
  sha256              text NOT NULL,
  storage_key         text NOT NULL UNIQUE,
  uploaded_by         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Durable change history for imports, sync, planner revisions and undo.
CREATE TABLE change_sets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id     uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  kind             text NOT NULL,          -- import | sync | planner | manual | undo
  trigger          text,
  reason           text,
  idempotency_key  text,
  status           text NOT NULL DEFAULT 'applied' CHECK (status IN ('pending','applied','undone','partially_undone','failed')),
  summary          jsonb NOT NULL DEFAULT '{}',
  created_by       uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  undone_at        timestamptz,
  undo_conflicts   jsonb
);
CREATE UNIQUE INDEX change_sets_idem ON change_sets(household_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE change_records (
  id               bigserial PRIMARY KEY,
  change_set_id    uuid NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
  entity           text NOT NULL,     -- events | measurements | ...
  entity_id        uuid NOT NULL,
  op               text NOT NULL CHECK (op IN ('insert','update','delete')),
  before           jsonb,
  after            jsonb,
  version_after    integer
);
CREATE INDEX change_records_set ON change_records(change_set_id);
CREATE INDEX change_records_entity ON change_records(entity, entity_id);

CREATE TABLE audit_log (
  id            bigserial PRIMARY KEY,
  household_id  uuid,
  actor_profile uuid,
  action        text NOT NULL,
  target        text,
  allowed       boolean NOT NULL,
  at            timestamptz NOT NULL DEFAULT now()
);
