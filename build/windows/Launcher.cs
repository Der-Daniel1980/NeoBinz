// NeoBinz.exe – startet die mitgelieferte Node-Laufzeit ohne Konsolenfenster.
// Aufbau des Programmordners:  NeoBinz.exe, runtime\node.exe, app\src\main.ts
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;
using System.Reflection;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading;
using System.Runtime.InteropServices;

[assembly: AssemblyTitle("NeoBinz")]
[assembly: AssemblyProduct("NeoBinz")]
[assembly: AssemblyDescription("NeoBinz – Usenet-Downloader")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

static class Launcher
{
    [STAThread]
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(dir, "runtime", "node.exe");
        string main = Path.Combine(dir, "app", "src", "main.ts");
        if (!File.Exists(node) || !File.Exists(main))
        {
            MessageBox.Show("NeoBinz ist unvollständig installiert (runtime\\node.exe oder app\\src\\main.ts fehlt).\nBitte NeoBinz neu installieren.",
                "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        string dataDir = Environment.GetEnvironmentVariable("NEOBINZ_HOME");
        if (string.IsNullOrEmpty(dataDir))
            dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "NeoBinz");

        // nzblnk:-Link → NeoBinz (falls nötig im Hintergrund) starten, dann mitgelieferten NZB-Monkey aufrufen
        if (args.Length >= 1 && args[0] == "--nzblnk")
            return HandleNzblnk(dir, node, main, dataDir, args.Length >= 2 ? args[1] : "");

        // Nur eine Instanz: ist das NeoBinz-Fenster schon offen, nach vorne holen statt ein zweites zu öffnen
        bool hasFiles = false;
        foreach (string a in args) if (!a.StartsWith("--")) hasFiles = true;
        bool noWindow = Array.IndexOf(args, "--no-window") >= 0;
        if (!noWindow && !hasFiles && Ping(ConfiguredPort(dataDir)) && BringExistingWindowToFront()) return 0;

        var sb = new StringBuilder();
        sb.Append(Quote(main));
        foreach (string a in args) sb.Append(' ').Append(Quote(a));
        string errFile = Path.Combine(dataDir, "startfehler.txt");
        try { if (File.Exists(errFile)) File.Delete(errFile); } catch { }

        var psi = new ProcessStartInfo(node, sb.ToString())
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = dir,
        };
        psi.EnvironmentVariables["NEOBINZ_LAUNCHER"] = "1";
        Process p;
        try { p = Process.Start(psi); }
        catch (Exception e)
        {
            MessageBox.Show("NeoBinz konnte nicht gestartet werden:\n" + e.Message, "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        // Startfehler (z.B. Port belegt) sichtbar machen statt still zu scheitern
        if (p.WaitForExit(8000) && p.ExitCode != 0)
        {
            string msg = "NeoBinz wurde mit einem Fehler beendet (Code " + p.ExitCode + ").";
            try { if (File.Exists(errFile)) msg += "\n\n" + File.ReadAllText(errFile); } catch { }
            MessageBox.Show(msg, "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return p.ExitCode;
        }
        return 0;
    }

    static int HandleNzblnk(string dir, string node, string main, string dataDir, string link)
    {
        string monkeyDir = Path.Combine(dir, "nzbmonkey");
        string monkey = Path.Combine(monkeyDir, "nzb-monkey-go.exe");
        if (!File.Exists(monkey))
        {
            MessageBox.Show("Der mitgelieferte NZB-Monkey fehlt. Bitte NeoBinz neu installieren.", "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        int port = ConfiguredPort(dataDir);
        if (!Ping(port))
        {
            // NeoBinz ohne Fenster starten; es richtet dabei auch die NZB-Monkey-Konfiguration ein
            var psi = new ProcessStartInfo(node, Quote(main) + " --no-window") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir };
            psi.EnvironmentVariables["NEOBINZ_LAUNCHER"] = "1";
            try { Process.Start(psi); } catch { }
            for (int i = 0; i < 60 && !Ping(port); i++) Thread.Sleep(250);
            if (!Ping(port))
            {
                MessageBox.Show("NeoBinz konnte nicht gestartet werden – der NZB-Monkey-Link wurde nicht verarbeitet.", "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
        // NZB-Monkey im eigenen Konsolenfenster (zeigt Suche und Ergebnis, schließt sich selbst)
        string cfg = Path.Combine(monkeyDir, "config.txt");
        var m = new ProcessStartInfo(monkey, "--config " + Quote(cfg) + " " + Quote(link)) { UseShellExecute = true, WorkingDirectory = monkeyDir };
        try { Process.Start(m); }
        catch (Exception e)
        {
            MessageBox.Show("NZB-Monkey konnte nicht gestartet werden:\n" + e.Message, "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        return 0;
    }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    /** Sucht das App-Fenster von NeoBinz (Titel „NeoBinz“, „↓ … – NeoBinz“, „⏸ NeoBinz“ in Edge/Chrome) und holt es nach vorne. */
    static bool BringExistingWindowToFront()
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h)) return true;
            var t = new StringBuilder(256);
            GetWindowText(h, t, t.Capacity);
            string title = t.ToString();
            if (title != "NeoBinz" && !title.EndsWith(" \u2013 NeoBinz") && title != "\u23F8 NeoBinz") return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            try
            {
                string name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
                if (name != "msedge" && name != "chrome" && name != "brave" && name != "chromium") return true;
            }
            catch { return true; }
            found = h;
            return false;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero) return false;
        if (IsIconic(found)) ShowWindow(found, 9); // SW_RESTORE
        SetForegroundWindow(found);
        return true;
    }

    static int ConfiguredPort(string dataDir)
    {
        try
        {
            string cfg = File.ReadAllText(Path.Combine(dataDir, "config.json"));
            var m = Regex.Match(cfg, "\"ui\"\\s*:\\s*\\{[^}]*?\"port\"\\s*:\\s*(\\d+)", RegexOptions.Singleline);
            if (m.Success) return int.Parse(m.Groups[1].Value);
        }
        catch { }
        return 6790;
    }

    static bool Ping(int port)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/ping");
            req.Timeout = 1500;
            req.Proxy = null;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
                return r.ReadToEnd().Contains("neobinz");
        }
        catch { return false; }
    }

    // Windows-Kommandozeilen-Quoting (CommandLineToArgvW-kompatibel)
    static string Quote(string s)
    {
        if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return s;
        var sb = new StringBuilder("\"");
        int bs = 0;
        foreach (char c in s)
        {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; continue; }
            sb.Append('\\', bs); bs = 0; sb.Append(c);
        }
        sb.Append('\\', bs * 2);
        sb.Append('"');
        return sb.ToString();
    }
}
