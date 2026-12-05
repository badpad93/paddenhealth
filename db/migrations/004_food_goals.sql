-- Milestone 4: foods, barcodes, recipes, reusable meals, meal assignment with per-person portions, intake, goals.

-- Nutrition is stored per defined serving (serving_size + serving_unit, optionally its weight in grams).
-- `nutrients` maps nutrient keys to numbers; a missing key or null value means UNKNOWN (never zero).
CREATE TABLE foods (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name          text NOT NULL,
  brand         text,
  barcode       text,
  serving_size  double precision NOT NULL DEFAULT 1,
  serving_unit  text NOT NULL DEFAULT 'serving',
  serving_grams double precision,
  nutrients     jsonb NOT NULL DEFAULT '{}',
  allergens     text[] NOT NULL DEFAULT '{}',
  source        text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','label','provider','import','correction')),
  provider_ref  text,
  created_by    uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX foods_household_name ON foods(household_id, lower(name));

-- Household barcode cache: provider hits, household corrections and unknown barcodes are all reused.
CREATE TABLE barcode_cache (
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  barcode       text NOT NULL,
  status        text NOT NULL CHECK (status IN ('found','unknown','corrected')),
  food_id       uuid REFERENCES foods(id) ON DELETE SET NULL,
  provider      text,
  fetched_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, barcode)
);

CREATE TABLE recipes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id   uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name           text NOT NULL,
  yield_servings double precision NOT NULL CHECK (yield_servings > 0),
  instructions   text,
  tags           text[] NOT NULL DEFAULT '{}',
  created_by     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE recipe_ingredients (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_id  uuid NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  food_id    uuid NOT NULL REFERENCES foods(id) ON DELETE RESTRICT,
  quantity   double precision NOT NULL CHECK (quantity > 0),
  unit       text NOT NULL DEFAULT 'serving' CHECK (unit IN ('serving','g')),
  position   integer NOT NULL DEFAULT 0
);

-- Reusable meals (e.g. "Taco night" = tacos recipe + side salad).
CREATE TABLE meals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name          text NOT NULL,
  created_by    uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE meal_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meal_id    uuid NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
  recipe_id  uuid REFERENCES recipes(id) ON DELETE CASCADE,
  food_id    uuid REFERENCES foods(id) ON DELETE CASCADE,
  servings   double precision NOT NULL CHECK (servings > 0),
  CHECK ((recipe_id IS NULL) <> (food_id IS NULL))
);

-- A planned meal is a calendar event (type 'meal') plus what is on the plate.
CREATE TABLE meal_plan_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  recipe_id  uuid REFERENCES recipes(id) ON DELETE RESTRICT,
  food_id    uuid REFERENCES foods(id) ON DELETE RESTRICT,
  servings   double precision NOT NULL CHECK (servings > 0),   -- base amount per 1x portion
  meal_id    uuid REFERENCES meals(id) ON DELETE SET NULL,
  CHECK ((recipe_id IS NULL) <> (food_id IS NULL))
);
CREATE INDEX meal_plan_items_event ON meal_plan_items(event_id);

-- Per-person, per-occurrence portion and ingredient customisation.
CREATE TABLE meal_portions (
  event_id    uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  multiplier  double precision NOT NULL DEFAULT 1 CHECK (multiplier >= 0),
  overrides   jsonb NOT NULL DEFAULT '[]',   -- [{foodId, action: 'remove'|'set'|'add', servings?}]
  PRIMARY KEY (event_id, profile_id)
);

-- Intake is tracked separately from the plan. Entries snapshot nutrients at log time.
CREATE TABLE intake_entries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id   uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id     uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  eaten_at       timestamptz NOT NULL,
  label          text NOT NULL,
  food_id        uuid REFERENCES foods(id) ON DELETE SET NULL,
  servings       double precision,
  nutrients      jsonb NOT NULL,             -- {key: {value, partial}} totals for this entry
  from_event_id  uuid REFERENCES events(id) ON DELETE SET NULL,
  created_by     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX intake_from_plan_once ON intake_entries(from_event_id, profile_id, food_id) WHERE from_event_id IS NOT NULL;
CREATE INDEX intake_profile_time ON intake_entries(profile_id, eaten_at);

CREATE TABLE food_preferences (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('allergy','avoid','prefer')),
  term        text NOT NULL,
  UNIQUE (profile_id, kind, term)
);

-- Several active goals per person; exactly one may be primary.
CREATE TABLE goals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  profile_id    uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('weight_loss','weight_gain','strength','endurance','general_fitness','nutrition','custom')),
  title         text NOT NULL,
  is_primary    boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','achieved','abandoned')),
  baseline      jsonb,          -- {metric, value, unit, at}
  target        jsonb,          -- {metric, value, unit}
  deadline      date,
  availability  jsonb NOT NULL DEFAULT '[]',   -- [{weekday 1-7, start 'HH:mm', end 'HH:mm'}]
  equipment     text[] NOT NULL DEFAULT '{}',
  preferences   jsonb NOT NULL DEFAULT '{}',   -- {sessionsPerWeek, sessionMinutes, activities[], mealsPerDay, dailyKcal}
  constraints   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX goals_one_primary ON goals(profile_id) WHERE is_primary AND status = 'active';
