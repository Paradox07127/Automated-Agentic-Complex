// The plain text window of life_windows.py: Notepad opens the user's own unsaved tabs beside the file it is given.
// Usage: Editor.exe <file> [<selection start> <length>]. It saves on every change. C# 5, as Add-Type compiles it.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class Editor {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    public static void Main(string[] args) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Form form = new Form { Text = Path.GetFileName(args[0]) + " - Editor", AutoScaleMode = AutoScaleMode.Dpi };
        TextBox text = new TextBox { Multiline = true, Dock = DockStyle.Fill, AcceptsReturn = true, AcceptsTab = true, MaxLength = 0, ScrollBars = ScrollBars.Vertical,
                                     HideSelection = false, Font = new Font("Microsoft YaHei UI", 12), AccessibleName = "Text" };
        text.Text = File.ReadAllText(args[0], Encoding.UTF8).Replace("\n", "\r\n");
        text.Select(args.Length > 1 ? int.Parse(args[1]) : 0, args.Length > 1 ? int.Parse(args[2]) : 0);
        text.TextChanged += delegate { File.WriteAllText(args[0], text.Text.Replace("\r\n", "\n"), new UTF8Encoding(false)); };
        // WinForms does not give a multiline box this key.
        text.KeyDown += delegate(object sender, KeyEventArgs e) { if (e.Control && e.KeyCode == Keys.A) { text.SelectAll(); e.SuppressKeyPress = true; } };
        form.Controls.Add(text);
        form.Shown += delegate { text.Focus(); };
        Application.Run(form);
    }
}
