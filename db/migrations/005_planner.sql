-- Milestone 5: planner conflicts that need a person's decision.
CREATE TABLE planner_conflicts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id      uuid REFERENCES events(id) ON DELETE CASCADE,   -- null when a session could not be placed at all
  plan_date     date,
  title         text NOT NULL,
  reason        text NOT NULL,
  trigger       text,
  choices       jsonb NOT NULL,     -- [{id, label, action, start?, end?, minutes?}]
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);
CREATE UNIQUE INDEX planner_conflicts_open_event ON planner_conflicts(event_id) WHERE status = 'open' AND event_id IS NOT NULL;
CREATE INDEX planner_conflicts_profile ON planner_conflicts(profile_id, status);
