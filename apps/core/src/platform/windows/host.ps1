# ASCII only: PowerShell 5.1 reads a BOM-less file in the local code page. Protocol and ops are described in host.ts.
param([string]$pipe)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -ReferencedAssemblies System.Web.Extensions, System.Core -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class YuanHost {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll", SetLastError = true)] static extern int WaitForSingleObject(IntPtr handle, int timeout);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, IntPtr key, int threads);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out int message, out IntPtr key, out IntPtr overlapped, int timeout);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(int flags, int pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint state);
  [DllImport("kernel32.dll")] static extern bool GetSystemPowerStatus(out Power power);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry {
    public int size, usage, pid; public IntPtr heap; public int module, threads, parent, priority, flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string file;
  }
  [StructLayout(LayoutKind.Sequential)] struct Power { public byte ac, flag, percent, saver; public int left, full; }

  class Group { public int pid; public List<IntPtr> jobs = new List<IntPtr>(); }
  static readonly Dictionary<int, Group> byKey = new Dictionary<int, Group>();
  static readonly Dictionary<int, int> keyOf = new Dictionary<int, int>();
  static readonly object gate = new object();
  static readonly IntPtr port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
  static int nextKey = 0;
  static readonly JavaScriptSerializer json = new JavaScriptSerializer();
  static StreamWriter output;

  static void Say(object message) { lock (output) { output.Write(json.Serialize(message) + "\n"); output.Flush(); } }
  static Exception Fail(string what) { return new Exception(what + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message); }

  static bool KillOnClose(IntPtr job, bool on) {
    int length = IntPtr.Size == 8 ? 144 : 112;
    IntPtr info = Marshal.AllocHGlobal(length);
    for (int i = 0; i < length; i++) Marshal.WriteByte(info, i, 0);
    Marshal.WriteInt32(info, 16, on ? 0x2000 : 0);
    bool ok = SetInformationJobObject(job, 9, info, length);
    Marshal.FreeHGlobal(info);
    return ok;
  }

  static IntPtr NewJob(int key) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw Fail("CreateJobObject");
    IntPtr info = Marshal.AllocHGlobal(IntPtr.Size * 2);
    Marshal.WriteIntPtr(info, 0, new IntPtr(key));
    Marshal.WriteIntPtr(info, IntPtr.Size, port);
    bool ok = KillOnClose(job, true) && SetInformationJobObject(job, 7, info, IntPtr.Size * 2);
    Marshal.FreeHGlobal(info);
    if (!ok) throw Fail("SetInformationJobObject");
    return job;
  }

  static int Active(IntPtr job) {
    IntPtr info = Marshal.AllocHGlobal(48);
    bool ok = QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero);
    int active = Marshal.ReadInt32(info, 40);
    Marshal.FreeHGlobal(info);
    if (!ok) throw Fail("QueryInformationJobObject");
    return active;
  }

  static int Active(Group group) { int active = 0; foreach (IntPtr job in group.jobs) active += Active(job); return active; }

  // node puts its children in a job of its own, and such a child cannot join a job that already holds outsiders: it gets a new one.
  static bool Join(Group group, int key, IntPtr process, out int error) {
    error = 0;
    // A child of a member is in already, and cannot be put in twice.
    bool member;
    foreach (IntPtr job in group.jobs) if (IsProcessInJob(process, job, out member) && member) return true;
    foreach (IntPtr job in group.jobs) if (AssignProcessToJobObject(job, process)) return true;
    IntPtr extra = NewJob(key);
    if (AssignProcessToJobObject(extra, process)) { group.jobs.Add(extra); return true; }
    error = Marshal.GetLastWin32Error();
    CloseHandle(extra);
    return false;
  }

  // root itself plus everything whose parent chain leads to it, minus what is already handled.
  static List<int> Tree(int root, HashSet<int> done) {
    var parents = new List<KeyValuePair<int, int>>();
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw Fail("CreateToolhelp32Snapshot");
    Entry entry = new Entry(); entry.size = Marshal.SizeOf(typeof(Entry));
    for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) parents.Add(new KeyValuePair<int, int>(entry.pid, entry.parent));
    CloseHandle(snapshot);
    var tree = new HashSet<int>(); tree.Add(root);
    for (int before = 0; before != tree.Count;) {
      before = tree.Count;
      foreach (var it in parents) if (it.Key != 0 && tree.Contains(it.Value)) tree.Add(it.Key);
    }
    tree.ExceptWith(done);
    return new List<int>(tree);
  }

  // False when it is gone already, or is an unrelated older process under a reused parent pid.
  static bool Enter(Group group, int key, int pid, long since) {
    IntPtr process = OpenProcess(0x101101, false, pid);
    if (process == IntPtr.Zero) return false;
    try {
      long created, a, b, c; int error;
      if (!GetProcessTimes(process, out created, out a, out b, out c) || (created - 116444736000000000L) / 10000 < since) return false;
      if (Join(group, key, process, out error)) return true;
      // One that is on its way out is refused too; it only needs a moment to be gone.
      if (WaitForSingleObject(process, 1000) == 0) return false;
      // The caller falls back to killing by parent pid, so what already joined has to stay alive.
      foreach (IntPtr job in group.jobs) { KillOnClose(job, false); CloseHandle(job); }
      throw new Exception("AssignProcessToJobObject " + pid + ": " + new Win32Exception(error).Message);
    } finally { CloseHandle(process); }
  }

  // Children started before the root got into the job are picked up by walking the tree until nothing new shows up.
  static bool Walk(Group group, int key, bool any, long since) {
    var done = new HashSet<int>(); done.Add(group.pid);
    for (;;) {
      var fresh = Tree(group.pid, done);
      if (fresh.Count == 0) break;
      foreach (int pid in fresh) { done.Add(pid); any |= Enter(group, key, pid, since); }
    }
    lock (gate) {
      if (!any || Active(group) == 0) { foreach (IntPtr job in group.jobs) CloseHandle(job); return false; }
      byKey[key] = group; keyOf[group.pid] = key;
      return true;
    }
  }

  static void Forget(int key) {
    Group group = byKey[key];
    byKey.Remove(key);
    int current;
    if (keyOf.TryGetValue(group.pid, out current) && current == key) keyOf.Remove(group.pid);
    foreach (IntPtr job in group.jobs) CloseHandle(job);
  }

  static bool Kill(int pid) {
    int key; Group group;
    lock (gate) {
      if (!keyOf.TryGetValue(pid, out key)) return false;
      group = byKey[key];
      foreach (IntPtr job in group.jobs) if (!TerminateJobObject(job, 137)) throw Fail("TerminateJobObject");
    }
    for (int i = 0; i < 500; i++) {
      lock (gate) {
        if (!byKey.ContainsKey(key)) return true;
        if (Active(group) == 0) { Forget(key); return true; }
      }
      Thread.Sleep(10);
    }
    throw new Exception("job of " + pid + " still has processes 5s after TerminateJobObject");
  }

  static List<int> Members(Group group) {
    var members = new List<int>();
    foreach (IntPtr job in group.jobs) members.AddRange(Members(job));
    return members;
  }

  static List<int> Members(IntPtr job) {
    int length = 8 + 4096 * IntPtr.Size;
    IntPtr info = Marshal.AllocHGlobal(length);
    bool ok = QueryInformationJobObject(job, 3, info, length, IntPtr.Zero);
    var members = new List<int>();
    if (ok) for (int i = 0; i < Marshal.ReadInt32(info, 4); i++) members.Add(Marshal.ReadIntPtr(info, 8 + i * IntPtr.Size).ToInt32());
    Marshal.FreeHGlobal(info);
    if (!ok) throw Fail("QueryInformationJobObject");
    return members;
  }

  // Repeats until nothing new shows up: a process may start another one while it is being killed.
  static bool KillExcept(int pid, HashSet<int> keep) {
    lock (gate) {
      int key;
      if (!keyOf.TryGetValue(pid, out key)) return false;
      for (bool more = true; more;) {
        more = false;
        foreach (int member in Members(byKey[key])) {
          if (!keep.Add(member)) continue;
          more = true;
          IntPtr process = OpenProcess(1, false, member);
          if (process == IntPtr.Zero) continue;
          TerminateProcess(process, 137);
          CloseHandle(process);
        }
      }
      return true;
    }
  }

  static void WatchJobs() {
    for (;;) {
      int message; IntPtr key, overlapped;
      if (!GetQueuedCompletionStatus(port, out message, out key, out overlapped, -1) || message != 4) continue;
      int pid = 0;
      lock (gate) {
        Group group;
        if (byKey.TryGetValue(key.ToInt32(), out group) && Active(group) == 0) { pid = group.pid; Forget(key.ToInt32()); }
      }
      if (pid != 0) Say(new Dictionary<string, object> { { "empty", pid } });
    }
  }

  static volatile bool busy, plugged;
  static readonly AutoResetEvent awakeChanged = new AutoResetEvent(false);
  // The state belongs to the thread that set it, so one thread keeps it; it also notices the charger coming and going.
  static void KeepAwake() {
    for (;;) {
      Power power;
      bool hold = busy || (plugged && GetSystemPowerStatus(out power) && power.ac == 1);
      SetThreadExecutionState(hold ? 0x80000001u : 0x80000000u);
      awakeChanged.WaitOne(plugged ? 20000 : -1);
    }
  }

  static object Do(string op, Dictionary<string, object> args) {
    switch (op) {
      case "ping": return true;
      case "kill": return Kill(Convert.ToInt32(args["group"]));
      case "killExcept":
        var keep = new HashSet<int>();
        foreach (object pid in (ICollection)args["keep"]) keep.Add(Convert.ToInt32(pid));
        return KillExcept(Convert.ToInt32(args["group"]), keep);
      case "count": lock (gate) { int key; return keyOf.TryGetValue(Convert.ToInt32(args["group"]), out key) ? Active(byKey[key]) : 0; }
      case "awake":
        if ((string)args["kind"] == "busy") busy = (bool)args["on"]; else plugged = (bool)args["on"];
        awakeChanged.Set();
        return true;
      default: throw new Exception("unknown op " + op);
    }
  }

  static void Background(ThreadStart body) { var thread = new Thread(body); thread.IsBackground = true; thread.Start(); }
  static void Answer(Dictionary<string, object> args, Func<object> work) {
    var reply = new Dictionary<string, object> { { "id", args["id"] } };
    try { reply["result"] = work(); } catch (Exception error) { reply["error"] = error.Message; }
    Say(reply);
  }
  public static void Run(string pipe) {
    // Busy machine: getting a new process into its job must not wait for its turn.
    System.Diagnostics.Process.GetCurrentProcess().PriorityClass = System.Diagnostics.ProcessPriorityClass.High;
    var utf8 = new UTF8Encoding(false);
    output = new StreamWriter(Console.OpenStandardOutput(), utf8);
    // Requests come over a pipe of their own; stdin only tells when core is gone.
    var server = new NamedPipeServerStream(pipe, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.None, 65536, 0);
    Background(() => { Stream stdin = Console.OpenStandardInput(); while (stdin.ReadByte() >= 0) { } Environment.Exit(0); });
    Say(new Dictionary<string, object> { { "ready", true } });
    server.WaitForConnection();
    var input = new StreamReader(server, utf8);
    Background(WatchJobs);
    Background(KeepAwake);
    for (string line = input.ReadLine(); line != null; line = input.ReadLine()) {
      var args = json.Deserialize<Dictionary<string, object>>(line);
      string op = (string)args["op"];
      if (op == "assign") {
        // The root goes in at once: what a Git Bash shell starts loses its parent within milliseconds, and no walk finds it after that.
        var group = new Group(); group.pid = Convert.ToInt32(args["pid"]);
        int key = ++nextKey; long since = Convert.ToInt64(args["since"]); bool any = false; Exception failed = null;
        try { any = Enter(group, key, group.pid, since); } catch (Exception error) { failed = error; }
        Background(() => Answer(args, () => { if (failed != null) throw failed; return Walk(group, key, any, since); }));
      }
      // A kill waits for the group to be gone; the next assign must not wait with it.
      else if (op == "kill") Background(() => Answer(args, () => Do(op, args)));
      else Answer(args, () => Do(op, args));
    }
  }
}
'@
[YuanHost]::Run($pipe)
