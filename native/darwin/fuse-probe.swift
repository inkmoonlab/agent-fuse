// fuse-probe: a tiny, read-only macOS sampler for agent-fuse.
//
// Prints one JSON object per line:
//   {"t": <ms>, "windows": {"com.apple.finder": 3, ...}, "apps": {"com.apple.finder": "Finder", ...},
//    "procs": [[pid, ppid, "name", start, uid, cpuNs|null], ...]}
//
// Windows are keyed by bundle id (stable across languages); "apps" gives each key's
// localized display name.
//
// It never opens windows and needs no special permission: window *counts* and owner
// names come from CGWindowListCopyWindowInfo, which only gates window titles behind
// Screen Recording. Process data comes from libproc.
//
// Usage: fuse-probe [--once] [--interval <ms>] [--no-windows] [--no-procs] [--selftest]

import AppKit
import CoreGraphics
import Darwin
import Foundation

struct Options {
    var once = false
    var interval = 1000
    var windows = true
    var procs = true
    var selftest = false
}

func parseOptions() -> Options {
    var o = Options()
    var args = CommandLine.arguments.dropFirst().makeIterator()
    while let a = args.next() {
        switch a {
        case "--once": o.once = true
        case "--interval": o.interval = max(100, Int(args.next() ?? "") ?? 1000)
        case "--no-windows": o.windows = false
        case "--no-procs": o.procs = false
        case "--selftest": o.selftest = true
        default:
            FileHandle.standardError.write("fuse-probe: unknown option \(a)\n".data(using: .utf8)!)
            exit(2)
        }
    }
    return o
}

struct WindowSample {
    var counts: [String: Int] = [:]
    var names: [String: String] = [:]
    var total = 0
    var named = 0
}

var bundleCache: [Int: String?] = [:]

func bundleId(_ pid: Int) -> String? {
    if let cached = bundleCache[pid] { return cached }
    let id = NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier
    bundleCache[pid] = id
    return id
}

/// Count normal (layer 0) windows per owning application.
func sampleWindows() -> WindowSample? {
    let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return nil }
    var s = WindowSample()
    for w in list {
        guard (w[kCGWindowLayer as String] as? Int) == 0 else { continue }
        if let b = w[kCGWindowBounds as String] as? NSDictionary,
           let rect = CGRect(dictionaryRepresentation: b as CFDictionary),
           rect.width < 40 || rect.height < 40 { continue } // status items, invisible helpers
        let pid = (w[kCGWindowOwnerPID as String] as? Int) ?? -1
        let name = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let key = bundleId(pid) ?? (name.isEmpty ? "pid:\(pid)" : name)
        if !name.isEmpty { s.named += 1; s.names[key] = name }
        s.total += 1
        s.counts[key, default: 0] += 1
    }
    return s
}

func cString<T>(_ tuple: inout T, capacity: Int) -> String {
    withUnsafePointer(to: &tuple) {
        $0.withMemoryRebound(to: CChar.self, capacity: capacity) { String(cString: $0) }
    }
}

var timebase: mach_timebase_info_data_t = {
    var tb = mach_timebase_info_data_t()
    mach_timebase_info(&tb)
    return tb
}()

/// [pid, ppid, name, startSeconds, uid, cpuNs|NSNull] for every process we can see.
func sampleProcs() -> [[Any]] {
    let needed = proc_listallpids(nil, 0)
    guard needed > 0 else { return [] }
    var pids = [pid_t](repeating: 0, count: Int(needed) + 128)
    let got = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard got > 0 else { return [] }
    let me = getuid()
    var out: [[Any]] = []
    out.reserveCapacity(Int(got))
    for i in 0..<min(Int(got), pids.count) {
        let pid = pids[i]
        if pid <= 0 { continue }
        var bsd = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, size) == size else { continue }
        var name = cString(&bsd.pbi_name, capacity: 2 * Int(MAXCOMLEN) + 1)
        if name.isEmpty { name = cString(&bsd.pbi_comm, capacity: Int(MAXCOMLEN) + 1) }
        let start = Double(bsd.pbi_start_tvsec) + Double(bsd.pbi_start_tvusec) / 1e6
        var cpu: Any = NSNull()
        if bsd.pbi_uid == me {
            var task = proc_taskinfo()
            let tsize = Int32(MemoryLayout<proc_taskinfo>.size)
            if proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &task, tsize) == tsize {
                let ticks = task.pti_total_user &+ task.pti_total_system
                cpu = ticks / UInt64(timebase.denom) * UInt64(timebase.numer)
            }
        }
        out.append([Int(pid), Int(bsd.pbi_ppid), name, start, Int(bsd.pbi_uid), cpu])
    }
    return out
}

func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    data.append(0x0A)
    FileHandle.standardOutput.write(data)
}

let opts = parseOptions()

if opts.selftest {
    let w = sampleWindows()
    let p = sampleProcs()
    let myCpu = p.first { ($0[0] as? Int) == Int(getpid()) }?[5]
    emit([
        "windows": w != nil,
        "windowOwnerNames": w.map { $0.total == 0 || $0.named > 0 } ?? false,
        "windowTotal": w?.total ?? 0,
        "procs": !p.isEmpty,
        "procCount": p.count,
        "cpu": myCpu != nil && !(myCpu is NSNull),
        "macos": ProcessInfo.processInfo.operatingSystemVersionString,
    ])
    exit(0)
}

let parent = getppid()
while true {
    var sample: [String: Any] = ["t": Int(Date().timeIntervalSince1970 * 1000)]
    if opts.windows, let w = sampleWindows() {
        sample["windows"] = w.counts
        sample["apps"] = w.names
    }
    if opts.procs { sample["procs"] = sampleProcs() }
    emit(sample)
    if opts.once { break }
    // Stop when the parent that started us goes away.
    if getppid() != parent { break }
    usleep(useconds_t(opts.interval * 1000))
}
