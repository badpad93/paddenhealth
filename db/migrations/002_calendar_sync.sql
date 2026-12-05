-- Milestone 2: Google Calendar two-way sync.

-- A connection is bound to its owner's profile at creation, independent of the profile shown on screen.
CREATE TABLE calendar_connections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id      uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  owner_profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  provider          text NOT NULL DEFAULT 'google',
  account_label     text,
  tokens_encrypted  text,                 -- AES-GCM encrypted OAuth tokens; never returned by the API
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','error')),
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE calendar_sources (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id         uuid NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  external_calendar_id  text NOT NULL,
  name                  text NOT NULL,
  access_role           text NOT NULL,         -- owner | writer | reader | freeBusyReader
  selected              boolean NOT NULL DEFAULT false,
  default_profile_id    uuid REFERENCES profiles(id) ON DELETE SET NULL,
  default_type          text NOT NULL DEFAULT 'other',
  sync_token            text,                  -- advanced only after a page is durably processed
  last_checked_at       timestamptz,
  last_success_at       timestamptz,
  last_error            text,
  UNIQUE (connection_id, external_calendar_id)
);

-- Durable mapping: calendar + external event (+ recurring occurrence) <-> tracker event.
CREATE TABLE calendar_links (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id                 uuid NOT NULL REFERENCES calendar_sources(id) ON DELETE CASCADE,
  external_event_id         text NOT NULL,
  external_recurring_id     text,
  external_original_start   timestamptz,
  event_id                  uuid REFERENCES events(id) ON DELETE SET NULL,
  direction                 text NOT NULL CHECK (direction IN ('pulled','pushed')),
  etag                      text,
  base_fields               jsonb NOT NULL,     -- last agreed scheduling fields (3-way merge base)
  last_synced_local_version integer NOT NULL,
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_event_id)
);
CREATE INDEX calendar_links_event ON calendar_links(event_id);

CREATE TABLE sync_conflicts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  link_id       uuid NOT NULL REFERENCES calendar_links(id) ON DELETE CASCADE,
  event_id      uuid REFERENCES events(id) ON DELETE CASCADE,
  base          jsonb NOT NULL,
  local         jsonb NOT NULL,
  remote        jsonb NOT NULL,
  remote_etag   text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);
CREATE UNIQUE INDEX sync_conflicts_open ON sync_conflicts(link_id) WHERE status = 'open';

-- Per-event export: destination calendar and a discreet external title.
ALTER TABLE events ADD COLUMN sync_destination uuid REFERENCES calendar_sources(id) ON DELETE SET NULL;
ALTER TABLE events ADD COLUMN external_title text;
