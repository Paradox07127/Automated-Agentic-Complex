// desk.swift on Windows: places the run's windows and reads them back. The only input it posts is the mouse move of nudge. Boxes are in 96-DPI pixels.
//   desk watch                              one line {"t", "ours"} per keyboard or mouse event, ours when the helper made it; the first line has "idle"
//   desk windows <pid>                      {"windows": [{id, title, frame}]}
//   desk place <pid> <window> <x> <y> <w> <h>   moves, sizes and brings the window to the front
//   desk close <pid> <window>               asks it to close
//   desk read <pid> <window>                {"title", "texts"}: every control's name, and its value after it
//   desk nudge                              moves the mouse as slightly as a hand may
//   desk front                              {"pid", "bundle", "window", "title"} of the front window; window 0 for the desktop and the taskbar
//   desk apps                               {"apps": {pid: executable}} of the processes with a window
// C# 5, as Windows PowerShell's Add-Type compiles it.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

public static class Desk {
    delegate bool EnumProc(IntPtr window, IntPtr data);
    delegate IntPtr HookProc(int code, IntPtr kind, IntPtr at);
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size, time; }
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc each, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, EnumProc each, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint which);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookExW(int kind, HookProc hook, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr kind, IntPtr at);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    const long MARKER = 0x44464355;  // win32::kInputMarker in app/helpers/windows
    const int SW_MINIMIZE = 6, SW_RESTORE = 9, CLOAKED = 14;
    const uint WM_CLOSE = 0x10, GW_OWNER = 4, NOZORDER_NOACTIVATE = 0x14;

    static readonly StreamWriter Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    static readonly BlockingCollection<object> Events = new BlockingCollection<object>();
    static HookProc keys, mouse;

    static void Emit(object value) {
        Out.WriteLine(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(value));
        Out.Flush();
    }

    static string Class(IntPtr window) { StringBuilder s = new StringBuilder(256); GetClassNameW(window, s, 256); return s.ToString(); }
    static string Title(IntPtr window) { StringBuilder s = new StringBuilder(512); GetWindowTextW(window, s, 512); return s.ToString(); }

    // A packaged app's window belongs to ApplicationFrameHost; the app's own process has a child of it. A folder window may
    // have an explorer.exe of its own: it counts as the shell's.
    static uint Owner(IntPtr window) {
        uint host, app = 0;
        GetWindowThreadProcessId(Class(window) == "CabinetWClass" ? GetShellWindow() : window, out host);
        if (Class(window) != "ApplicationFrameWindow") return host;
        EnumChildWindows(window, delegate(IntPtr child, IntPtr _) {
            uint pid;
            GetWindowThreadProcessId(child, out pid);
            if (pid != host) app = pid;
            return app == 0;
        }, IntPtr.Zero);
        return app == 0 ? host : app;
    }

    static string Executable(uint pid) {
        try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant() + ".exe"; } catch (ArgumentException) { return ""; }
    }

    static bool Shell(IntPtr window, uint pid) { return Executable(pid) == "explorer.exe" && Class(window) != "CabinetWClass"; }

    static List<IntPtr> Windows() {
        List<IntPtr> found = new List<IntPtr>();
        EnumWindows(delegate(IntPtr window, IntPtr _) {
            int cloaked;
            if (IsWindowVisible(window) && GetWindow(window, GW_OWNER) == IntPtr.Zero && Title(window) != "" &&
                (DwmGetWindowAttribute(window, CLOAKED, out cloaked, 4) != 0 || cloaked == 0) && !Shell(window, Owner(window))) found.Add(window);
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static int[] Frame(IntPtr window) {
        Rect r;
        GetWindowRect(window, out r);
        return new[] { r.left, r.top, r.right - r.left, r.bottom - r.top };
    }

    static void Front(IntPtr window) {
        uint pid, own = GetCurrentThreadId(), theirs = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        bool attached = theirs != 0 && theirs != own && AttachThreadInput(own, theirs, true);
        try {
            BringWindowToTop(window);
            SetForegroundWindow(window);
        } finally {
            if (attached) AttachThreadInput(own, theirs, false);
        }
        if (GetForegroundWindow() == window) return;
        ShowWindow(window, SW_MINIMIZE);
        ShowWindow(window, SW_RESTORE);
        SetForegroundWindow(window);
    }

    static void Watch() {
        LastInput last = new LastInput { size = 8 };
        GetLastInputInfo(ref last);
        Emit(new Dictionary<string, object> { { "idle", unchecked((uint)Environment.TickCount - last.time) / 1000.0 } });
        // MSLLHOOKSTRUCT has dwExtraInfo at 24, KBDLLHOOKSTRUCT at 16 (x64). A slow hook is dropped by the system: another thread writes.
        keys = delegate(int code, IntPtr kind, IntPtr at) { Seen(code, Marshal.ReadInt64(at, 16)); return CallNextHookEx(IntPtr.Zero, code, kind, at); };
        mouse = delegate(int code, IntPtr kind, IntPtr at) { Seen(code, Marshal.ReadInt64(at, 24)); return CallNextHookEx(IntPtr.Zero, code, kind, at); };
        foreach (KeyValuePair<int, HookProc> hook in new Dictionary<int, HookProc> { { 13, keys }, { 14, mouse } })
            if (SetWindowsHookExW(hook.Key, hook.Value, IntPtr.Zero, 0) == IntPtr.Zero) throw new InvalidOperationException("no input hook");
        Thread writer = new Thread(delegate() { foreach (object seen in Events.GetConsumingEnumerable()) Emit(seen); });
        writer.IsBackground = true;
        writer.Start();
        Application.Run();
    }

    static void Seen(int code, long extra) {
        if (code == 0) Events.Add(new Dictionary<string, object> {
            { "t", (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds }, { "ours", (extra & 0xffffffff) == MARKER } });
    }

    static List<string> Texts(IntPtr window) {
        List<string> texts = new List<string>();
        foreach (AutomationElement e in AutomationElement.FromHandle(window).FindAll(TreeScope.Descendants, Automation.ControlViewCondition)) {
            object pattern;
            if (e.Current.Name != "") texts.Add(e.Current.Name);
            if (e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) texts.Add(((ValuePattern)pattern).Current.Value);
        }
        return texts;
    }

    [STAThread]
    public static int Main(string[] args) {
        SetProcessDpiAwarenessContext(new IntPtr(-4));  // per monitor, version 2
        try {
            IntPtr window = args.Length > 2 ? new IntPtr(long.Parse(args[2])) : IntPtr.Zero;
            switch (args.Length > 0 ? args[0] : "") {
                case "watch": Watch(); break;
                case "windows":
                    List<object> rows = new List<object>();
                    foreach (IntPtr w in Windows())
                        if (Owner(w) == uint.Parse(args[1]))
                            rows.Add(new Dictionary<string, object> { { "id", w.ToInt64() }, { "title", Title(w) }, { "frame", Frame(w) } });
                    Emit(new Dictionary<string, object> { { "windows", rows } });
                    break;
                case "place":
                    double scale = GetDpiForSystem() / 96.0;
                    int[] box = new int[4];
                    for (int i = 0; i < 4; i++) box[i] = (int)(double.Parse(args[3 + i]) * scale);
                    SetWindowPos(window, IntPtr.Zero, box[0], box[1], box[2], box[3], NOZORDER_NOACTIVATE);
                    Front(window);
                    Emit(new Dictionary<string, object> { { "frame", Frame(window) } });
                    break;
                case "close": Emit(new Dictionary<string, object> { { "posted", PostMessageW(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero) } }); break;
                case "read": Emit(new Dictionary<string, object> { { "title", Title(window) }, { "texts", Texts(window) } }); break;
                case "nudge":
                    for (int i = 0; i < 3; i++) { mouse_event(1, 3, 2, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(16); }  // MOUSEEVENTF_MOVE
                    Emit(new Dictionary<string, object> { { "nudged", true } });
                    break;
                case "front":
                    IntPtr front = GetForegroundWindow();
                    uint pid = Owner(front);
                    Emit(new Dictionary<string, object> { { "pid", pid }, { "bundle", Executable(pid) }, { "window", Shell(front, pid) ? 0 : front.ToInt64() }, { "title", Title(front) } });
                    break;
                case "apps":
                    Dictionary<string, object> apps = new Dictionary<string, object>();
                    foreach (IntPtr w in Windows()) apps[Owner(w).ToString()] = Executable(Owner(w));
                    Emit(new Dictionary<string, object> { { "apps", apps } });
                    break;
                default: throw new ArgumentException("usage: see the head of desk.cs");
            }
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
