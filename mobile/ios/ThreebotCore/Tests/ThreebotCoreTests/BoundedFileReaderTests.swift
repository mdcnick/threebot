import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif
import XCTest
@testable import ThreebotCore

final class BoundedFileReaderTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("threebot-bounded-read-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        tempDir = base
    }

    override func tearDownWithError() throws {
        if let tempDir {
            try? FileManager.default.removeItem(at: tempDir)
        }
        try super.tearDownWithError()
    }

    func testReadsRegularFileWithinCeiling() throws {
        let payload = Data("hello threebot".utf8)
        let fileURL = tempDir.appendingPathComponent("note.txt")
        try payload.write(to: fileURL)

        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: payload.count), .ok(payload))
        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: payload.count, chunkSize: 4), .ok(payload))
        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: Int.max), .ok(payload))
        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: Int.max, chunkSize: Int.max), .ok(payload))
    }

    func testReadsRegularFileThroughSymlinkedParentDirectory() throws {
        let realDir = tempDir.appendingPathComponent("real", isDirectory: true)
        try FileManager.default.createDirectory(at: realDir, withIntermediateDirectories: true)
        let payload = Data("inside symlinked parent".utf8)
        let realFile = realDir.appendingPathComponent("clip.mov")
        try payload.write(to: realFile)

        let dirLink = tempDir.appendingPathComponent("alias")
        try FileManager.default.createSymbolicLink(at: dirLink, withDestinationURL: realDir)
        let viaParentLink = dirLink.appendingPathComponent("clip.mov")

        XCTAssertEqual(BoundedFileReader.read(at: viaParentLink, ceiling: 1024), .ok(payload))
    }

    func testRejectsOversizedRegularFileAndNonPositiveCeiling() throws {
        let payload = Data(repeating: 0x41, count: 32)
        let fileURL = tempDir.appendingPathComponent("big.bin")
        try payload.write(to: fileURL)

        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: 31), .tooLarge)
        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: 0), .tooLarge)
        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: -1), .tooLarge)
    }

    func testRejectsEmptyRegularFile() throws {
        let fileURL = tempDir.appendingPathComponent("empty.txt")
        try Data().write(to: fileURL)

        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: 1024), .failed)
    }

    func testRejectsSymlinkWithoutFollowingTarget() throws {
        let targetURL = tempDir.appendingPathComponent("target.txt")
        try Data("secret".utf8).write(to: targetURL)
        let linkURL = tempDir.appendingPathComponent("link.txt")
        try FileManager.default.createSymbolicLink(at: linkURL, withDestinationURL: targetURL)

        XCTAssertEqual(BoundedFileReader.read(at: linkURL, ceiling: 1024), .failed)
        // Even if the symlink target exceeds the ceiling, a symlink fails as non-regular rather than reporting tooLarge.
        XCTAssertEqual(BoundedFileReader.read(at: linkURL, ceiling: 2), .failed)
    }

    func testRejectsDirectoryAndPackage() throws {
        let dirURL = tempDir.appendingPathComponent("folder", isDirectory: true)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
        XCTAssertEqual(BoundedFileReader.read(at: dirURL, ceiling: 1024), .failed)

        let packageURL = tempDir.appendingPathComponent("doc.rtfd", isDirectory: true)
        try FileManager.default.createDirectory(at: packageURL, withIntermediateDirectories: true)
        try Data("rtf".utf8).write(to: packageURL.appendingPathComponent("TXT.rtf"))
        XCTAssertEqual(BoundedFileReader.read(at: packageURL, ceiling: 1024), .failed)
    }

    func testRejectsNamedPipeWithoutBlocking() throws {
        let fifoURL = tempDir.appendingPathComponent("pipe.fifo")
        let created = fifoURL.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return mkfifo(path, 0o600)
        }
        XCTAssertEqual(created, 0)

        let done = expectation(description: "FIFO rejection completes without blocking")
        DispatchQueue.global(qos: .userInitiated).async {
            let result = BoundedFileReader.read(at: fifoURL, ceiling: 1024)
            XCTAssertEqual(result, .failed)
            done.fulfill()
        }
        wait(for: [done], timeout: 2.0)
    }

    func testDescriptorSafeguardsRejectPostMetadataSwapToSymlinkDirectoryOrFifo() throws {
        let secretURL = tempDir.appendingPathComponent("secret.txt")
        try Data("secret".utf8).write(to: secretURL)

        // Swap a regular file for a symlink after resourceValues preflight and before open().
        let symlinkSwapURL = tempDir.appendingPathComponent("swap-symlink.txt")
        try Data("legit".utf8).write(to: symlinkSwapURL)
        var symlinkChecks = 0
        var symlinkSwapped = false
        let symlinkResult = BoundedFileReader.read(at: symlinkSwapURL, ceiling: 1024) {
            symlinkChecks += 1
            if symlinkChecks == 2 {
                do {
                    try FileManager.default.removeItem(at: symlinkSwapURL)
                    try FileManager.default.createSymbolicLink(at: symlinkSwapURL, withDestinationURL: secretURL)
                    symlinkSwapped = true
                } catch {
                    XCTFail("Failed to swap regular file to symlink: \(error)")
                }
            }
            return false
        }
        XCTAssertTrue(symlinkSwapped)
        XCTAssertEqual(symlinkResult, .failed)

        // Swap a regular file for a directory after resourceValues preflight and before open().
        let dirSwapURL = tempDir.appendingPathComponent("swap-dir")
        try Data("legit".utf8).write(to: dirSwapURL)
        var dirChecks = 0
        var dirSwapped = false
        let dirResult = BoundedFileReader.read(at: dirSwapURL, ceiling: 1024) {
            dirChecks += 1
            if dirChecks == 2 {
                do {
                    try FileManager.default.removeItem(at: dirSwapURL)
                    try FileManager.default.createDirectory(at: dirSwapURL, withIntermediateDirectories: true)
                    dirSwapped = true
                } catch {
                    XCTFail("Failed to swap regular file to directory: \(error)")
                }
            }
            return false
        }
        XCTAssertTrue(dirSwapped)
        XCTAssertEqual(dirResult, .failed)

        // Swap a regular file for a FIFO after resourceValues preflight and before open().
        let fifoSwapURL = tempDir.appendingPathComponent("swap-fifo")
        try Data("legit".utf8).write(to: fifoSwapURL)
        let done = expectation(description: "TOCTOU FIFO swap rejected without blocking")
        DispatchQueue.global(qos: .userInitiated).async {
            var fifoChecks = 0
            var fifoSwapped = false
            let fifoResult = BoundedFileReader.read(at: fifoSwapURL, ceiling: 1024) {
                fifoChecks += 1
                if fifoChecks == 2 {
                    do {
                        try FileManager.default.removeItem(at: fifoSwapURL)
                        let created = fifoSwapURL.withUnsafeFileSystemRepresentation { path -> Int32 in
                            guard let path else { return -1 }
                            return mkfifo(path, 0o600)
                        }
                        XCTAssertEqual(created, 0)
                        fifoSwapped = (created == 0)
                    } catch {
                        XCTFail("Failed to swap regular file to FIFO: \(error)")
                    }
                }
                return false
            }
            XCTAssertTrue(fifoSwapped)
            XCTAssertEqual(fifoResult, .failed)
            done.fulfill()
        }
        wait(for: [done], timeout: 2.0)
    }

    func testRejectsNonFileURLAndMissingFile() {
        let remote = URL(string: "https://example.com/file.txt")!
        XCTAssertEqual(BoundedFileReader.read(at: remote, ceiling: 1024), .failed)

        let missing = tempDir.appendingPathComponent("does-not-exist.txt")
        XCTAssertEqual(BoundedFileReader.read(at: missing, ceiling: 1024), .failed)
    }

    func testRespectsAbandonmentBeforeAndDuringRead() throws {
        let payload = Data(repeating: 0x5a, count: 64)
        let fileURL = tempDir.appendingPathComponent("stream.bin")
        try payload.write(to: fileURL)

        XCTAssertEqual(BoundedFileReader.read(at: fileURL, ceiling: 128, isAbandoned: { true }), .failed)

        var checks = 0
        let result = BoundedFileReader.read(at: fileURL, ceiling: 128, chunkSize: 8) {
            checks += 1
            return checks >= 4
        }
        XCTAssertEqual(result, .failed)
    }
}
