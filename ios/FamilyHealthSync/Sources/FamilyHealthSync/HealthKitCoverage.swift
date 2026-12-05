import HealthKit

/// HealthKit type coverage inventory. Mirrors server/src/metrics.ts and docs/healthkit-coverage.md.
public struct CoveredType: Sendable {
    public enum Reader: Sendable { case quantity(unit: HKUnit), category, workout, bloodPressure, electrocardiogram, stateOfMind, clinical }
    public let identifier: String
    public let sampleType: HKSampleType
    public let reader: Reader
    public let frequency: HKUpdateFrequency
}

public enum HealthKitCoverage {
    private static func q(_ id: HKQuantityTypeIdentifier, _ unit: HKUnit, _ f: HKUpdateFrequency = .immediate) -> CoveredType {
        CoveredType(identifier: id.rawValue, sampleType: HKQuantityType(id), reader: .quantity(unit: unit), frequency: f)
    }
    private static func c(_ id: HKCategoryTypeIdentifier) -> CoveredType {
        CoveredType(identifier: id.rawValue, sampleType: HKCategoryType(id), reader: .category, frequency: .immediate)
    }

    /// Readers grouped by kind: measurements (quantities), categories, workouts and complex records.
    public static let all: [CoveredType] = [
        q(.stepCount, .count(), .hourly),               // iOS caps step background delivery at hourly
        q(.distanceWalkingRunning, .meterUnit(with: .kilo)),
        q(.flightsClimbed, .count()),
        q(.activeEnergyBurned, .kilocalorie()),
        q(.basalEnergyBurned, .kilocalorie()),
        q(.appleExerciseTime, .minute()),
        q(.heartRate, HKUnit.count().unitDivided(by: .minute())),
        q(.restingHeartRate, HKUnit.count().unitDivided(by: .minute())),
        q(.walkingHeartRateAverage, HKUnit.count().unitDivided(by: .minute())),
        q(.heartRateVariabilitySDNN, .secondUnit(with: .milli)),
        q(.oxygenSaturation, .percent()),
        q(.respiratoryRate, HKUnit.count().unitDivided(by: .minute())),
        q(.bodyTemperature, .degreeFahrenheit()),
        q(.bloodGlucose, HKUnit(from: "mg/dL")),
        q(.bodyMass, .pound()),
        q(.height, .inch()),
        q(.bodyMassIndex, .count()),
        q(.bodyFatPercentage, .percent()),
        q(.leanBodyMass, .pound()),
        q(.waistCircumference, .inch()),
        q(.vo2Max, HKUnit(from: "ml/kg*min"), .daily),
        q(.dietaryEnergyConsumed, .kilocalorie()),
        q(.dietaryProtein, .gram()),
        q(.dietaryCarbohydrates, .gram()),
        q(.dietaryFatTotal, .gram()),
        q(.dietaryWater, .literUnit(with: .milli)),
        q(.environmentalAudioExposure, .decibelAWeightedSoundPressureLevel(), .hourly),
        c(.sleepAnalysis), c(.mindfulSession), c(.menstrualFlow), c(.highHeartRateEvent), c(.irregularHeartRhythmEvent),
        CoveredType(identifier: "HKWorkoutTypeIdentifier", sampleType: HKObjectType.workoutType(), reader: .workout, frequency: .immediate),
        CoveredType(identifier: HKCorrelationTypeIdentifier.bloodPressure.rawValue, sampleType: HKCorrelationType(.bloodPressure), reader: .bloodPressure, frequency: .immediate),
        CoveredType(identifier: "HKDataTypeIdentifierElectrocardiogram", sampleType: HKObjectType.electrocardiogramType(), reader: .electrocardiogram, frequency: .immediate),
        CoveredType(identifier: "HKDataTypeIdentifierStateOfMind", sampleType: HKSampleType.stateOfMindType(), reader: .stateOfMind, frequency: .immediate),
        // Clinical records need the Health Records entitlement; enable only when the app has it.
    ]

    /// Read permissions requested. Blood pressure correlations are authorised through their component quantity types.
    public static var readTypes: Set<HKObjectType> {
        var s = Set<HKObjectType>(all.map { $0.sampleType as HKObjectType }.filter { !($0 is HKCorrelationType) })
        s.insert(HKQuantityType(.bloodPressureSystolic)); s.insert(HKQuantityType(.bloodPressureDiastolic))
        return s
    }
}
