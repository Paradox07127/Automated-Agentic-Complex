// The Windows target window of a live end-to-end run: three named buttons, a notes field and a visible step "Step N of TOTAL".
// Usage: LiveE2EFixture.exe <total steps> <ledger.jsonl> <state.json>. Every press is appended to the ledger with its wall
// time and the state file rewritten; stdin takes `front`, `reset`, `poke`, `shot <png>` and `quit`, stdout prints one JSON line per
// change. C# 5, as Windows PowerShell's Add-Type compiles it.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class Program {
    [STAThread]
    public static int Main(string[] args) {
        int total;
        if (args.Length != 3 || !int.TryParse(args[0], out total) || total < 1) {
            Console.Error.WriteLine("usage: LiveE2EFixture <total steps> <ledger.jsonl> <state.json>");
            return 2;
        }
        Application.EnableVisualStyles();
        Application.Run(new Fixture(total, args[1], args[2]));
        return 0;
    }
}

public sealed class Fixture : Form {
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint attach, uint to, bool on);
    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hwnd, int command);
    const int SW_MINIMIZE = 6, SW_RESTORE = 9;

    static readonly string[] Titles = { "Back", "Next", "Reset" };
    readonly int total;
    readonly string ledger, statePath;
    readonly Label label = new Label();
    readonly TextBox notes = new TextBox();
    int step = 1;

    public Fixture(int total, string ledger, string statePath) {
        this.total = total;
        this.ledger = ledger;
        this.statePath = statePath;
        File.WriteAllText(ledger, "");
        Text = "Live E2E Fixture";
        ClientSize = new Size(560, 260);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        label.Font = new Font("Segoe UI", 22, FontStyle.Bold);
        label.TextAlign = ContentAlignment.MiddleCenter;
        label.SetBounds(20, 24, 520, 56);
        Controls.Add(label);
        for (int i = 0; i < Titles.Length; i++) {
            Button button = new Button();
            button.Text = Titles[i];
            button.Font = new Font("Segoe UI", 14);
            button.SetBounds(70 + i * 150, 104, 120, 44);
            // No button takes focus: a stray key from the desktop's user must not press one.
            button.TabStop = false;
            button.Click += Press;
            Controls.Add(button);
        }
        notes.AccessibleName = "Notes";
        notes.TabStop = false;
        notes.SetBounds(100, 180, 360, 30);
        Controls.Add(notes);
        SetStep(step);
    }

    void SetStep(int value) {
        step = value;
        label.Text = "Step " + step + " of " + total;
    }

    // The harness takes the foreground itself, only while the desktop's user is idle.
    protected override bool ShowWithoutActivation { get { return true; } }

    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        ActiveControl = null;
        Record("ready", "\"pid\":" + Process.GetCurrentProcess().Id + ",\"window\":" + Handle.ToInt64());
        Thread reader = new Thread(Commands);
        reader.IsBackground = true;
        reader.Start();
    }

    // Takes the foreground from the window holding it, without any input: the foreground lock lets a thread that shares
    // the holder's input state through; a restore from minimized is the second try. Whether this window has it now.
    bool Front() {
        IntPtr holder = GetForegroundWindow();
        uint own = GetCurrentThreadId(), theirs = holder == IntPtr.Zero ? 0 : GetWindowThreadProcessId(holder, IntPtr.Zero);
        bool attached = theirs != 0 && theirs != own && AttachThreadInput(own, theirs, true);
        try {
            BringWindowToTop(Handle);
            SetForegroundWindow(Handle);
            Activate();
        } finally {
            if (attached) AttachThreadInput(own, theirs, false);
        }
        if (GetForegroundWindow() != Handle) {
            ShowWindow(Handle, SW_MINIMIZE);
            ShowWindow(Handle, SW_RESTORE);
            SetForegroundWindow(Handle);
        }
        return GetForegroundWindow() == Handle;
    }

    void Press(object sender, EventArgs e) {
        string title = ((Button)sender).Text;
        if (title == "Next") SetStep(Math.Min(step + 1, total));
        else if (title == "Back") SetStep(Math.Max(step - 1, 1));
        else SetStep(1);
        Record("press", "\"button\":" + Quote(title));
    }

    void Commands() {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
            string command = line.Trim();
            BeginInvoke((MethodInvoker)delegate { Run(command); });
        }
        BeginInvoke((MethodInvoker)delegate { Close(); });
    }

    void Run(string command) {
        if (command == "front") {
            Record("front", "\"front\":" + (Front() ? "true" : "false"));
        } else if (command == "reset") {
            notes.Text = "";
            SetStep(1);
            Record("reset", null);
        } else if (command == "poke") {
            Poke();
        } else if (command.StartsWith("shot ")) {
            Shot(command.Substring(5));
        } else if (command == "quit") {
            Close();
        }
    }

    // INPUT with its MOUSEINPUT: the nested struct's pointer-sized field aligns it as the native union is aligned.
    [StructLayout(LayoutKind.Sequential)]
    struct MouseData { public int dx, dy, mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct MouseInput { public int type; public MouseData mi; }
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint count, MouseInput[] inputs, int size);
    [DllImport("user32.dll")]
    static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(Point at);
    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    const int MOVE = 0x1, LEFTDOWN = 0x2, LEFTUP = 0x4, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000;
    const uint GA_ROOT = 2;

    // The user's own input as the helper's Raw Input watch sees it (no control.act dwExtraInfo marker): the pointer moves
    // to a blank corner of this window and clicks once there, only while this window is in front and owns that point.
    void Poke() {
        Point at = PointToScreen(new Point(14, ClientSize.Height - 14));
        if (GetForegroundWindow() != Handle) {
            Record("poke_refused", "\"check\":\"front\"");
            return;
        }
        if (GetAncestor(WindowFromPoint(at), GA_ROOT) != Handle) {
            Record("poke_refused", "\"check\":\"point\"");
            return;
        }
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        int x = (int)((at.X - left) * 65535L / Math.Max(1, width - 1)), y = (int)((at.Y - top) * 65535L / Math.Max(1, height - 1));
        MouseInput[] inputs = new MouseInput[3];
        int[] flags = { MOVE | ABSOLUTE | VIRTUALDESK, LEFTDOWN, LEFTUP };
        for (int i = 0; i < 3; i++) {
            inputs[i].mi.dx = x;
            inputs[i].mi.dy = y;
            inputs[i].mi.dwFlags = flags[i] | ABSOLUTE | VIRTUALDESK;
        }
        uint sent = SendInput(3, inputs, Marshal.SizeOf(typeof(MouseInput)));
        if (sent == 3) Record("poke", null);
        else Record("poke_refused", "\"sent\":" + sent);
    }

    // This window alone, drawn by itself; never the screen.
    void Shot(string path) {
        using (Bitmap bitmap = new Bitmap(Width, Height)) {
            DrawToBitmap(bitmap, new Rectangle(0, 0, Width, Height));
            string partial = path + ".partial";
            bitmap.Save(partial, ImageFormat.Png);
            if (File.Exists(path)) File.Replace(partial, path, null);
            else File.Move(partial, path);
        }
    }

    void Record(string kind, string extra) {
        double now = (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
        string line = "{\"t\":" + now.ToString("0.000000", CultureInfo.InvariantCulture) + ",\"event\":" + Quote(kind) +
                      ",\"step\":" + step + (extra == null ? "" : "," + extra) + "}";
        File.AppendAllText(ledger, line + "\n", new UTF8Encoding(false));
        WriteState();
        Console.Out.WriteLine(line);
        Console.Out.Flush();
    }

    // What the window shows, for the harness's read-back; replaced whole, retried while a reader holds it open.
    void WriteState() {
        StringBuilder buttons = new StringBuilder();
        foreach (string title in Titles) buttons.Append(buttons.Length == 0 ? "" : ",").Append(Quote(title));
        string state = "{\"title\":" + Quote(Text) + ",\"buttons\":[" + buttons + "],\"text\":" + Quote(label.Text) +
                       ",\"notes\":" + Quote(notes.Text) + ",\"step\":" + step + ",\"total\":" + total + "}";
        string partial = statePath + ".partial";
        File.WriteAllText(partial, state, new UTF8Encoding(false));
        for (int attempt = 0; ; attempt++) {
            try {
                if (File.Exists(statePath)) File.Replace(partial, statePath, null);
                else File.Move(partial, statePath);
                return;
            } catch (Exception error) {
                if (!(error is IOException || error is UnauthorizedAccessException) || attempt == 50) throw;
                Thread.Sleep(20);
            }
        }
    }

    // A JSON string, ASCII only.
    static string Quote(string text) {
        StringBuilder quoted = new StringBuilder("\"");
        foreach (char c in text) {
            if (c == '"' || c == '\\') quoted.Append('\\').Append(c);
            else if (c < 0x20 || c > 0x7e) quoted.Append("\\u").Append(((int)c).ToString("x4"));
            else quoted.Append(c);
        }
        return quoted.Append('"').ToString();
    }
}
