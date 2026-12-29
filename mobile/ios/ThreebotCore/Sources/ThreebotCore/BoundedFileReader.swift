import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public enum BoundedFileRead: Equatable, Sendable {
    case ok(Data)
    case tooLarge
    case failed
}

/// Reads at most `ceiling` bytes from a local regular file without following symlinks at the final
/// path component, stopping immediately if the file exceeds `ceiling`, is non-regular (directory,
/// package, symlink, FIFO, socket, or device), is empty, or `isAbandoned()` turns true.
public enum BoundedFileReader {
    public static func read(
        at url: URL,
        ceiling: Int,
        chunkSize: Int = 256 * 1024,
        isAbandoned: () -> Bool = { false }
    ) -> BoundedFileRead {
        guard ceiling > 0 else { return .tooLarge }
        guard !isAbandoned(), url.isFileURL else { return .failed }

        // Reject known non-regular files (symlinks, directories, packages) before open(), then
        // enforce atomically on the opened descriptor via O_NOFOLLOW + fstat(S_ISREG) below.
        if let values = try? url.resourceValues(forKeys: [
            .isRegularFileKey,
            .isSymbolicLinkKey,
            .isDirectoryKey,
            .isPackageKey,
            .fileSizeKey,
        ]) {
            if values.isSymbolicLink == true
                || values.isDirectory == true
                || values.isPackage == true
                || values.isRegularFile == false {
                return .failed
            }
            if let size = values.fileSize, size > ceiling {
                return .tooLarge
            }
        }

        guard !isAbandoned() else { return .failed }

        let fd: Int32 = url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return -1 }
            return open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard fd >= 0 else { return .failed }

        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
            close(fd)
            return .failed
        }
        let fileSize = Int64(st.st_size)
        if fileSize > Int64(ceiling) {
            close(fd)
            return .tooLarge
        }

        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }

        let effectiveChunkSize = max(1, chunkSize)
        var data = Data()
        if fileSize > 0 {
            data.reserveCapacity(Int(min(fileSize, Int64(ceiling))))
        }
        do {
            while true {
                if isAbandoned() { return .failed }
                let remaining = ceiling - data.count
                let maxChunk = remaining < effectiveChunkSize ? remaining + 1 : effectiveChunkSize
                guard let chunk = try handle.read(upToCount: maxChunk), !chunk.isEmpty else { break }
                data.append(chunk)
                if data.count > ceiling { return .tooLarge }
            }
            return data.isEmpty ? .failed : .ok(data)
        } catch {
            return .failed
        }
    }
}
