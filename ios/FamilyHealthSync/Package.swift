// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "FamilyHealthSync",
    platforms: [.iOS(.v18)],
    products: [.library(name: "FamilyHealthSync", targets: ["FamilyHealthSync"])],
    targets: [
        .target(name: "FamilyHealthSync"),
        .testTarget(name: "FamilyHealthSyncTests", dependencies: ["FamilyHealthSync"]),
    ]
)
