// HealthKit type coverage inventory (target: iOS 18 SDK; re-verify against the current SDK before release).
// Mirrored in ios/FamilyHealthSync/Sources/HealthKitCoverage.swift and documented in docs/healthkit-coverage.md.
export type Kind = 'quantity' | 'category' | 'workout' | 'record';
export type Frequency = 'immediate' | 'hourly' | 'daily' | 'none';

export interface MetricDef {
  id: string;                 // HealthKit identifier (or app-defined for non-HK metrics)
  label: string;
  kind: Kind;
  unit?: string;              // display/default unit (HKUnit string); original units are always preserved
  aliases: string[];          // accepted in spreadsheet imports
  /** Fastest background delivery we request; the system may deliver less often. */
  background: Frequency;
  historical: boolean;        // full history is readable (subject to authorization)
  incremental: 'anchored' | 'none';
  display: 'trend' | 'list' | 'summary';
  notes?: string;
}

const q = (id: string, label: string, unit: string, aliases: string[], background: Frequency = 'immediate', notes?: string): MetricDef =>
  ({ id: `HKQuantityTypeIdentifier${id}`, label, kind: 'quantity', unit, aliases, background, historical: true, incremental: 'anchored', display: 'trend', notes });
const c = (id: string, label: string, aliases: string[], notes?: string): MetricDef =>
  ({ id: `HKCategoryTypeIdentifier${id}`, label, kind: 'category', aliases, background: 'immediate', historical: true, incremental: 'anchored', display: 'list', notes });

export const METRICS: MetricDef[] = [
  q('StepCount', 'Steps', 'count', ['steps', 'step count'], 'hourly', 'iOS caps step background delivery at hourly'),
  q('DistanceWalkingRunning', 'Walking + running distance', 'km', ['distance', 'walking distance']),
  q('FlightsClimbed', 'Flights climbed', 'count', ['flights']),
  q('ActiveEnergyBurned', 'Active energy', 'kcal', ['active energy', 'active calories']),
  q('BasalEnergyBurned', 'Resting energy', 'kcal', ['resting energy', 'basal energy']),
  q('AppleExerciseTime', 'Exercise minutes', 'min', ['exercise minutes']),
  q('HeartRate', 'Heart rate', 'count/min', ['heart rate', 'pulse', 'hr']),
  q('RestingHeartRate', 'Resting heart rate', 'count/min', ['resting heart rate', 'rhr']),
  q('WalkingHeartRateAverage', 'Walking heart rate average', 'count/min', ['walking heart rate']),
  q('HeartRateVariabilitySDNN', 'Heart rate variability (SDNN)', 'ms', ['hrv']),
  q('OxygenSaturation', 'Blood oxygen', '%', ['spo2', 'oxygen saturation', 'blood oxygen']),
  q('RespiratoryRate', 'Respiratory rate', 'count/min', ['respiratory rate']),
  q('BodyTemperature', 'Body temperature', 'degF', ['temperature', 'body temperature']),
  q('BloodPressureSystolic', 'Blood pressure (systolic)', 'mmHg', ['systolic', 'bp systolic'], 'immediate', 'Usually stored inside an HKCorrelation (BloodPressure)'),
  q('BloodPressureDiastolic', 'Blood pressure (diastolic)', 'mmHg', ['diastolic', 'bp diastolic'], 'immediate', 'Usually stored inside an HKCorrelation (BloodPressure)'),
  q('BloodGlucose', 'Blood glucose', 'mg/dL', ['glucose', 'blood glucose', 'blood sugar']),
  q('BodyMass', 'Weight', 'lb', ['weight', 'body mass']),
  q('Height', 'Height', 'in', ['height']),
  q('BodyMassIndex', 'BMI', 'count', ['bmi']),
  q('BodyFatPercentage', 'Body fat', '%', ['body fat']),
  q('LeanBodyMass', 'Lean body mass', 'lb', ['lean mass']),
  q('WaistCircumference', 'Waist circumference', 'in', ['waist']),
  q('VO2Max', 'VO2 max', 'mL/(kg*min)', ['vo2 max', 'vo2max'], 'daily'),
  q('DietaryEnergyConsumed', 'Dietary energy', 'kcal', ['calories', 'dietary energy']),
  q('DietaryProtein', 'Protein', 'g', ['protein']),
  q('DietaryCarbohydrates', 'Carbohydrates', 'g', ['carbs', 'carbohydrates']),
  q('DietaryFatTotal', 'Total fat', 'g', ['fat', 'total fat']),
  q('DietaryWater', 'Water', 'mL', ['water']),
  q('EnvironmentalAudioExposure', 'Environmental sound', 'dBASPL', ['noise'], 'hourly'),
  c('SleepAnalysis', 'Sleep', ['sleep'], 'Values: inBed, asleepCore/Deep/REM, awake'),
  c('MindfulSession', 'Mindful minutes', ['mindful', 'meditation']),
  c('MenstrualFlow', 'Menstrual flow', ['menstrual flow', 'period']),
  c('HighHeartRateEvent', 'High heart rate notification', ['high heart rate event']),
  c('IrregularHeartRhythmEvent', 'Irregular rhythm notification', ['irregular rhythm']),
  { id: 'HKWorkoutTypeIdentifier', label: 'Workouts', kind: 'workout', aliases: ['workout', 'workouts'], background: 'immediate', historical: true, incremental: 'anchored', display: 'list', notes: 'Activity type, duration, energy, distance in payload; routes not imported' },
  { id: 'HKCorrelationTypeIdentifierBloodPressure', label: 'Blood pressure reading', kind: 'record', unit: 'mmHg', aliases: ['blood pressure', 'bp'], background: 'immediate', historical: true, incremental: 'anchored', display: 'list', notes: 'Read as systolic+diastolic pair; payload keeps both' },
  { id: 'HKDataTypeIdentifierElectrocardiogram', label: 'ECG', kind: 'record', aliases: ['ecg'], background: 'immediate', historical: true, incremental: 'anchored', display: 'summary', notes: 'Classification and average heart rate stored; voltage samples not imported' },
  { id: 'HKDataTypeIdentifierStateOfMind', label: 'State of mind', kind: 'record', aliases: ['state of mind', 'mood'], background: 'immediate', historical: true, incremental: 'anchored', display: 'list', notes: 'iOS 18+' },
  { id: 'HKClinicalTypeIdentifierLabResultRecord', label: 'Lab results (health records)', kind: 'record', aliases: ['lab result'], background: 'none', historical: true, incremental: 'anchored', display: 'list', notes: 'Requires the Clinical Health Records entitlement; FHIR resource kept in payload' },
];

const byId = new Map(METRICS.map((m) => [m.id.toLowerCase(), m]));
const byAlias = new Map<string, MetricDef>();
for (const m of METRICS) { byAlias.set(m.label.toLowerCase(), m); for (const a of m.aliases) byAlias.set(a.toLowerCase(), m); }

/** Resolve an identifier, label or alias. Unknown names are allowed as custom metrics (prefixed `custom:`). */
export function resolveMetric(name: string): MetricDef | { id: string; label: string; kind: Kind; custom: true } {
  const k = name.trim().toLowerCase();
  const m = byId.get(k) ?? byAlias.get(k) ?? byId.get(`hkquantitytypeidentifier${k}`);
  if (m) return m;
  return { id: `custom:${name.trim()}`, label: name.trim(), kind: 'quantity', custom: true };
}
export const metricLabel = (id: string) => byId.get(id.toLowerCase())?.label ?? id.replace(/^custom:/, '');
