// NeoBinz-Setup.exe / Uninstall.exe (gleiche Quelle; Uninstall mit /define:UNINSTALLER).
// Installation pro Benutzer (ohne Administratorrechte) nach %LOCALAPPDATA%\Programs\NeoBinz.
// /UPDATE: Aufruf durch den eingebauten Updater (rust/app/src/updater.rs, dort steht der Ablauf mit dem Ordner update).
// Optionen: /S = still (Standardwerte), /D=<Ordner>, /NOSTART, /NODESKTOP, /NOASSOC, /NONZBLNK, /AUTOSTART
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("NeoBinz Setup")]
[assembly: AssemblyProduct("NeoBinz")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

static class Setup
{
    public const string Version = "0.1.0";
    const string ProgId = "NeoBinz.nzb";
#if UPDATETEST
    // Testbau für den Updater: berührt ein vorhandenes NeoBinz nicht
    const string AppName = "NeoBinzUpdateTest";
    const int DefaultPort = 6999;
#else
    const string AppName = "NeoBinz";
    const int DefaultPort = 6790;
#endif
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + AppName;
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string NzblnkKey = @"Software\Classes\nzblnk";

    public static string DefaultDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", AppName); }
    }
    static string DataDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), AppName); }
    }
    static string StartMenuLink
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"); }
    }
    static string DesktopLink
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"); }
    }

    [DllImport("shell32.dll")]
    static extern void SHChangeNotify(int eventId, int flags, IntPtr item1, IntPtr item2);

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool silent = Has(args, "/S");
#if UNINSTALLER
        return RunUninstall(args, silent);
#else
        string dir = DefaultDir;
        foreach (string a in args) if (a.StartsWith("/D=", StringComparison.OrdinalIgnoreCase)) dir = a.Substring(3).Trim(new[] { '"' });
        var opts = new Options { Dir = dir, Desktop = !Has(args, "/NODESKTOP"), Assoc = !Has(args, "/NOASSOC"), Start = !Has(args, "/NOSTART"), Autostart = Has(args, "/AUTOSTART"), Nzblnk = !Has(args, "/NONZBLNK") };
        if (Has(args, "/UPDATE"))
        {
            try { Update(dir); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        }
        if (silent)
        {
            try { Install(opts, s => Console.WriteLine(s)); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        }
        Application.Run(new SetupForm(opts));
        return 0;
#endif
    }

    static bool Has(string[] args, string flag)
    {
        foreach (string a in args) if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    public class Options { public string Dir; public bool Desktop, Assoc, Start, Autostart, Nzblnk; }

    // ------------------------------------------------------------------ laufende Instanz beenden
    static int ConfiguredPort()
    {
        try
        {
            string cfg = File.ReadAllText(Path.Combine(DataDir, "config.json"));
            var m = Regex.Match(cfg, "\"ui\"\\s*:\\s*\\{[^}]*?\"port\"\\s*:\\s*(\\d+)", RegexOptions.Singleline);
            if (m.Success) return int.Parse(m.Groups[1].Value);
        }
        catch { }
        return DefaultPort;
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

    public static void StopRunning(Action<string> log)
    {
        int port = ConfiguredPort();
        if (!Ping(port)) return;
        log("Beende laufendes NeoBinz …");
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/shutdown");
            req.Method = "POST";
            req.Proxy = null;
            req.Headers.Add("X-NeoBinz", "1");
            req.ContentLength = 0;
            req.Timeout = 3000;
            req.GetResponse().Close();
        }
        catch { }
        for (int i = 0; i < 40 && Ping(port); i++) Thread.Sleep(250);
        // Programm speichert beim Beenden noch die Warteschlange und gibt dann seine Sperrdatei frei
        var lockWait = Stopwatch.StartNew();
        while (File.Exists(Path.Combine(DataDir, "neobinz.lock")) && lockWait.ElapsedMilliseconds < 15000) Thread.Sleep(250);
        WaitForExit("node", 3000, true);
        Thread.Sleep(500); // Zeit geben, Dateien freizugeben
    }

    /// Wartet, bis Prozesse dieses Namens (nur aus dem NeoBinz-Programmordner, falls onlyOurs) beendet sind.
    static void WaitForExit(string name, int ms, bool onlyOurs = false)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < ms)
        {
            bool any = false;
            foreach (var p in Process.GetProcessesByName(name))
            {
                try
                {
                    if (p.Id == Process.GetCurrentProcess().Id) continue;
                    if (onlyOurs && p.MainModule.FileName.IndexOf(@"\NeoBinz\", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    any = true;
                }
                catch { }
                finally { p.Dispose(); }
            }
            if (!any) return;
            Thread.Sleep(250);
        }
    }

#if !UNINSTALLER
    // ------------------------------------------------------------------ Installation
    public static void Install(Options o, Action<string> log)
    {
        StopRunning(log);
        string dir = Path.GetFullPath(o.Dir);
        Directory.CreateDirectory(dir);
        ClearUpdater(dir);
        // alte Programmdateien ersetzen (nzbmonkey wurde bis 0.7.6 mitgeliefert, jetzt sucht NeoBinz selbst; Benutzerdaten liegen in %APPDATA%\NeoBinz und bleiben)
        foreach (string sub in new[] { "app", "runtime", "tools", "nzbmonkey", "licenses" })
        {
            string p = Path.Combine(dir, sub);
            if (Directory.Exists(p)) { log("Entferne alte Version: " + sub); DeleteDirRetry(p); }
        }
        // Eine laufende neobinz.exe (z. B. die KI-Schnittstelle --mcp) sperrt die Datei – umbenennen geht trotzdem.
        foreach (string old in Directory.GetFiles(dir, "*.alt-*")) { try { File.Delete(old); } catch { } }
        string mainExe = Path.Combine(dir, "NeoBinz.exe");
        if (File.Exists(mainExe))
        {
            try { File.Delete(mainExe); }
            catch (Exception) { try { File.Move(mainExe, mainExe + ".alt-" + Guid.NewGuid().ToString("N").Substring(0, 8)); } catch { } }
        }
        log("Entpacke Programmdateien …");
        Unpack(dir);

        string exe = Path.Combine(dir, "NeoBinz.exe");
        log("Erstelle Verknüpfungen …");
        CreateShortcut(StartMenuLink, exe, "", dir, "NeoBinz – Usenet-Downloader");
        if (o.Desktop) CreateShortcut(DesktopLink, exe, "", dir, "NeoBinz – Usenet-Downloader");

        if (o.Assoc) { log("Verknüpfe .nzb-Dateien mit NeoBinz …"); RegisterNzb(exe, log); }
        if (o.Nzblnk) { log("Verknüpfe NZB-Links (nzblnk:) …"); RegisterNzblnk(exe); }

        using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (o.Autostart) k.SetValue(AppName, "\"" + exe + "\" --no-window");
            else if (k.GetValue(AppName) != null) k.DeleteValue(AppName, false);
        }

        using (var k = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            k.SetValue("DisplayName", AppName);
            k.SetValue("DisplayVersion", Version);
            k.SetValue("Publisher", "NeoBinz");
            k.SetValue("DisplayIcon", exe + ",0");
            k.SetValue("InstallLocation", dir);
            k.SetValue("UninstallString", "\"" + Path.Combine(dir, "Uninstall.exe") + "\"");
            k.SetValue("QuietUninstallString", "\"" + Path.Combine(dir, "Uninstall.exe") + "\" /S");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            k.SetValue("EstimatedSize", (int)(DirSize(dir) / 1024), RegistryValueKind.DWord);
        }
        log("Installation abgeschlossen.");
        if (o.Start) Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true, WorkingDirectory = dir });
    }

    /// Entpackt Programmdateien und Uninstall.exe nach dir; Pfade nach außen werden übersprungen.
    static void Unpack(string dir)
    {
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
        using (var zip = new ZipArchive(s, ZipArchiveMode.Read))
        {
            foreach (ZipArchiveEntry e in zip.Entries)
            {
                string target = Path.GetFullPath(Path.Combine(dir, e.FullName));
                if (!target.StartsWith(dir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue;
                if (e.FullName.EndsWith("/") || e.FullName.EndsWith("\\")) { Directory.CreateDirectory(target); continue; }
                Directory.CreateDirectory(Path.GetDirectoryName(target));
                using (Stream from = e.Open()) WriteFile(target, from);
            }
        }
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Uninstall.exe")) WriteFile(Path.Combine(dir, "Uninstall.exe"), s);
    }

    static void WriteFile(string target, Stream from)
    {
        for (int attempt = 0; ; attempt++)
        {
            FileStream f;
            try { f = File.Create(target); }
            catch (IOException) { if (attempt >= 20) throw; Thread.Sleep(250); continue; }
            using (f) { from.CopyTo(f); f.Flush(true); } // bis auf die Platte, bevor getauscht wird
            return;
        }
    }

    // ------------------------------------------------------------------ Aufruf durch den eingebauten Updater
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateHardLinkW(string newName, string existing, IntPtr security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileExW(string from, string to, int flags);

    /// Tauscht nur die Programmdateien. Verknüpfungen, Dateizuordnung und Autostart bleiben, wie der Nutzer sie hat.
    /// Bricht das ab, stellt der Updater mit tausch.txt die alte Fassung wieder her.
    static void Update(string target)
    {
        string dir = Path.GetFullPath(target).TrimEnd(new[] { '\\' });
        string up = Path.Combine(dir, "update"), neu = Path.Combine(up, "neu"), alt = Path.Combine(up, "alt"), journal = Path.Combine(up, "tausch.txt");
        const string Exe = "NeoBinz.exe";
        if (!File.Exists(Path.Combine(dir, Exe)) || File.Exists(journal)) throw new Exception("Kein NeoBinz zum Aktualisieren in " + dir);
        DeleteDirRetry(neu);
        Directory.CreateDirectory(neu);
        Unpack(neu);

        // Eine alte Fassung, die noch läuft (KI-Schnittstelle --mcp), lässt sich nur umbenennen, nicht löschen.
        string altExe = Path.Combine(alt, Exe);
        if (File.Exists(altExe))
        {
            try { File.Delete(altExe); }
            catch (Exception) { File.Move(altExe, Path.Combine(up, "weg-" + Guid.NewGuid().ToString("N").Substring(0, 8))); }
        }
        DeleteDirRetry(alt);
        Directory.CreateDirectory(alt);

        var items = new List<string>();
        foreach (string p in Directory.GetFileSystemEntries(neu)) if (!string.Equals(Path.GetFileName(p), Exe, StringComparison.OrdinalIgnoreCase)) items.Add(Path.GetFileName(p));
        items.Add(Exe); // das Programm zuletzt
        byte[] text = new System.Text.UTF8Encoding(false).GetBytes("vor\n" + string.Join("\n", items.ToArray()) + "\n");
        using (var f = File.Create(journal + ".neu")) { f.Write(text, 0, text.Length); f.Flush(true); }
        File.Move(journal + ".neu", journal);

        foreach (string n in items)
        {
            string from = Path.Combine(neu, n), to = Path.Combine(dir, n), keep = Path.Combine(alt, n);
            // Mit einem zweiten Namen für die alte Datei wird das Programm in einem Schritt ersetzt.
            if (n == Exe && CreateHardLinkW(keep, to, IntPtr.Zero))
            {
                if (MoveFileExW(from, to, 1 | 8)) continue;
                File.Delete(keep);
            }
            if (Directory.Exists(to) || File.Exists(to)) MoveRetry(to, keep);
            try { MoveRetry(from, to); }
            catch (Exception) { if (!File.Exists(to) && !Directory.Exists(to)) MoveRetry(keep, to); throw; }
        }

        using (var k = Registry.CurrentUser.OpenSubKey(UninstallKey, true))
        {
            string at = k == null ? null : k.GetValue("InstallLocation") as string;
            if (at != null && string.Equals(at.TrimEnd(new[] { '\\' }), dir, StringComparison.OrdinalIgnoreCase))
            {
                k.SetValue("DisplayVersion", Version);
                k.SetValue("EstimatedSize", (int)((DirSize(dir) - DirSize(up)) / 1024), RegistryValueKind.DWord);
            }
        }
        File.Delete(journal);
        DeleteDirRetry(neu);
    }

    static void MoveRetry(string from, string to)
    {
        for (int i = 0; ; i++)
        {
            try { if (Directory.Exists(from)) Directory.Move(from, to); else File.Move(from, to); return; }
            catch (Exception) { if (i >= 12) throw; Thread.Sleep(250); }
        }
    }

    /// Installation von Hand: abwarten, falls der Updater gerade arbeitet, und seinen alten Stand verwerfen.
    static void ClearUpdater(string dir)
    {
        string up = Path.Combine(dir, "update"), busy = Path.Combine(up, "aktiv.lock");
        for (int i = 0; i < 120 && File.Exists(busy); i++)
        {
            try { using (new FileStream(busy, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { } break; }
            catch (IOException) { Thread.Sleep(250); }
            catch (UnauthorizedAccessException) { break; }
        }
        try { if (Directory.Exists(up)) Directory.Delete(up, true); } catch { }
        try { File.Delete(Path.Combine(up, "tausch.txt")); File.Delete(Path.Combine(up, "status.json")); } catch { }
    }

    static void RegisterNzb(string exe, Action<string> log)
    {
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.nzb"))
        {
            k.SetValue("", ProgId);
            k.SetValue("Content Type", "application/x-nzb");
            k.SetValue("PerceivedType", "document");
        }
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.nzb\OpenWithProgids")) k.SetValue(ProgId, new byte[0], RegistryValueKind.None);
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + ProgId))
        {
            k.SetValue("", "NZB-Datei");
            k.SetValue("FriendlyTypeName", "NZB-Datei (NeoBinz)");
        }
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + ProgId + @"\DefaultIcon")) k.SetValue("", "\"" + exe + "\",0");
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + ProgId + @"\shell\open\command")) k.SetValue("", "\"" + exe + "\" \"%1\"");
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\NeoBinz.exe"))
            k.SetValue("FriendlyAppName", "NeoBinz");
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\NeoBinz.exe\SupportedTypes")) k.SetValue(".nzb", "");
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\NeoBinz.exe\shell\open\command")) k.SetValue("", "\"" + exe + "\" \"%1\"");

        // Eine früher in Windows gewählte Standard-App (z.B. Alt.Binz) hat Vorrang vor der Registrierung.
        // Da der Nutzer die Zuordnung ausdrücklich gewählt hat, wird diese Auswahl zurückgesetzt.
        const string uc = @"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.nzb\UserChoice";
        using (var k = Registry.CurrentUser.OpenSubKey(uc))
        {
            if (k != null && !string.Equals(k.GetValue("ProgId") as string, ProgId, StringComparison.OrdinalIgnoreCase))
            {
                try { Registry.CurrentUser.DeleteSubKeyTree(uc, false); log("Bisherige Standard-App für .nzb zurückgesetzt."); }
                catch { log("Hinweis: Windows hat eine andere Standard-App für .nzb gespeichert. Rechtsklick auf eine .nzb → Öffnen mit → NeoBinz → Immer."); }
            }
        }
        SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero); // SHCNE_ASSOCCHANGED
    }

    static void RegisterNzblnk(string exe)
    {
        string cmd = "\"" + exe + "\" --nzblnk \"%1\"";
        // Vorherigen Eintrag (z.B. eines separat installierten NZB-Monkey) für die Deinstallation sichern
        using (var k = Registry.CurrentUser.OpenSubKey(NzblnkKey + @"\shell\open\command"))
        {
            string prev = k == null ? null : k.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
            if (prev != null && prev.IndexOf("--nzblnk", StringComparison.OrdinalIgnoreCase) < 0)
                using (var u = Registry.CurrentUser.CreateSubKey(UninstallKey + @"\Backup")) u.SetValue("NzblnkCommand", prev);
        }
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey))
        {
            k.SetValue("", "URL:NZB-Link (NeoBinz)");
            k.SetValue("URL Protocol", "");
        }
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey + @"\DefaultIcon")) k.SetValue("", "\"" + exe + "\",0");
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey + @"\shell\open\command")) k.SetValue("", cmd);
    }

    static void CreateShortcut(string lnk, string target, string args, string workDir, string desc)
    {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        try
        {
            object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
            Type st = sc.GetType();
            st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
            st.InvokeMember("Arguments", BindingFlags.SetProperty, null, sc, new object[] { args });
            st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { workDir });
            st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { desc });
            st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { target + ",0" });
            st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
            Marshal.FinalReleaseComObject(sc);
        }
        finally { Marshal.FinalReleaseComObject(shell); }
    }

    static long DirSize(string dir)
    {
        long n = 0;
        try { foreach (string f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories)) n += new FileInfo(f).Length; } catch { }
        return n;
    }
#endif

    static void DeleteDirRetry(string p)
    {
        for (int i = 0; ; i++)
        {
            try { if (Directory.Exists(p)) Directory.Delete(p, true); return; }
            catch (Exception) { if (i >= 20) throw; Thread.Sleep(300); }
        }
    }

#if UNINSTALLER
    // ------------------------------------------------------------------ Deinstallation
    static int RunUninstall(string[] args, bool silent)
    {
        string self = Assembly.GetExecutingAssembly().Location;
        string dir = null;
        foreach (string a in args) if (a.StartsWith("/DIR=", StringComparison.OrdinalIgnoreCase)) dir = a.Substring(5).Trim(new[] { '"' });
        bool removeData = Has(args, "/REMOVEDATA");

        if (dir == null)
        {
            // Erster Aufruf aus dem Programmordner: Rückfrage, dann Kopie in %TEMP% starten (eigene Datei ist sonst gesperrt)
            dir = Path.GetDirectoryName(self);
            if (!silent)
            {
                if (MessageBox.Show("NeoBinz wirklich deinstallieren?\n\nHeruntergeladene Dateien bleiben erhalten.", "NeoBinz deinstallieren",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 1;
                removeData = MessageBox.Show("Auch Einstellungen, Server-Zugangsdaten und Warteschlange löschen?\n(" + DataDir + ")",
                    "NeoBinz deinstallieren", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
            }
            string tmp = Path.Combine(Path.GetTempPath(), "NeoBinz-Uninstall-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".exe");
            File.Copy(self, tmp, true);
            var psi = new ProcessStartInfo(tmp, "/DIR=\"" + dir + "\"" + (silent ? " /S" : "") + (removeData ? " /REMOVEDATA" : "")) { UseShellExecute = false };
            Process.Start(psi);
            return 0; // Original beendet sich sofort, damit die Kopie diese Datei löschen kann
        }

        Thread.Sleep(500);
        StopRunning(s => { });
        var errors = new List<string>();
        Try(errors, () => { if (File.Exists(StartMenuLink)) File.Delete(StartMenuLink); });
        Try(errors, () => { if (File.Exists(DesktopLink)) File.Delete(DesktopLink); });
        Try(errors, () =>
        {
            using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Classes\.nzb", true))
            {
                if (k != null)
                {
                    if (string.Equals(k.GetValue("") as string, ProgId, StringComparison.OrdinalIgnoreCase)) k.SetValue("", "");
                    using (var o = k.OpenSubKey("OpenWithProgids", true)) if (o != null) o.DeleteValue(ProgId, false);
                }
            }
            Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\" + ProgId, false);
            Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\Applications\NeoBinz.exe", false);
            RestoreNzblnk();
            using (var k = Registry.CurrentUser.OpenSubKey(RunKey, true)) if (k != null) k.DeleteValue(AppName, false);
            Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
            SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero);
        });
        Try(errors, () =>
        {
            foreach (string sub in new[] { "app", "runtime", "tools", "nzbmonkey", "licenses" }) DeleteDirRetry(Path.Combine(dir, sub));
            foreach (string f in new[] { "NeoBinz.exe", "Uninstall.exe" })
            {
                string p = Path.Combine(dir, f);
                for (int i = 0; File.Exists(p); i++)
                {
                    try { File.Delete(p); }
                    catch (Exception) { if (i >= 40) throw; Thread.Sleep(250); }
                }
            }
            // README.md der Rust-Ausgabe; eine fremde Datei gleichen Namens bleibt liegen
            string readme = Path.Combine(dir, "README.md");
            if (File.Exists(readme) && File.ReadAllText(readme).TrimStart().StartsWith("# NeoBinz", StringComparison.Ordinal)) File.Delete(readme);
            foreach (string old in Directory.GetFiles(dir, "*.alt-*")) { try { File.Delete(old); } catch { } }
            if (Directory.Exists(dir) && Directory.GetFileSystemEntries(dir).Length == 0) Directory.Delete(dir);
        });
        // eigener Schritt: Hier kann eine alte Fassung liegen, die noch läuft (KI-Schnittstelle --mcp)
        Try(errors, () =>
        {
            DeleteDirRetry(Path.Combine(dir, "update"));
            if (Directory.Exists(dir) && Directory.GetFileSystemEntries(dir).Length == 0) Directory.Delete(dir);
        });
        if (removeData) Try(errors, () => DeleteDirRetry(DataDir));

        // temporäre Kopie nach Ende löschen
        Process.Start(new ProcessStartInfo("cmd.exe", "/c ping 127.0.0.1 -n 3 >nul & del \"" + self + "\"") { CreateNoWindow = true, UseShellExecute = false });
        if (!silent)
        {
            if (errors.Count == 0) MessageBox.Show("NeoBinz wurde deinstalliert.", "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Information);
            else MessageBox.Show("NeoBinz wurde deinstalliert, aber nicht alles konnte entfernt werden:\n\n" + string.Join("\n", errors.ToArray()), "NeoBinz", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        return errors.Count == 0 ? 0 : 2;
    }

    static void RestoreNzblnk()
    {
        string ours = null;
        using (var k = Registry.CurrentUser.OpenSubKey(NzblnkKey + @"\shell\open\command")) if (k != null) ours = k.GetValue("") as string;
        if (ours == null || ours.IndexOf("--nzblnk", StringComparison.OrdinalIgnoreCase) < 0) return; // gehört nicht (mehr) uns
        string prev = null;
        using (var b = Registry.CurrentUser.OpenSubKey(UninstallKey + @"\Backup")) if (b != null) prev = b.GetValue("NzblnkCommand") as string;
        if (string.IsNullOrEmpty(prev)) { Registry.CurrentUser.DeleteSubKeyTree(NzblnkKey, false); return; }
        // früheren Eintrag (z.B. separater NZB-Monkey) wiederherstellen
        var m = System.Text.RegularExpressions.Regex.Match(prev, "^\"([^\"]+)\"");
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey))
        {
            k.SetValue("", "NZB Monkey Go app");
            k.SetValue("URL Protocol", "");
        }
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey + @"\DefaultIcon")) k.SetValue("", (m.Success ? m.Groups[1].Value : "") + ",1");
        using (var k = Registry.CurrentUser.CreateSubKey(NzblnkKey + @"\shell\open\command")) k.SetValue("", prev, RegistryValueKind.ExpandString);
    }

    static void Try(List<string> errors, Action a)
    {
        try { a(); } catch (Exception e) { errors.Add(e.Message); }
    }
#endif
}

#if !UNINSTALLER
// ------------------------------------------------------------------ Installationsfenster
class SetupForm : Form
{
    readonly Setup.Options opts;
    readonly TextBox dirBox = new TextBox();
    readonly CheckBox desktop = new CheckBox(), assoc = new CheckBox(), start = new CheckBox(), autostart = new CheckBox(), nzblnk = new CheckBox();
    readonly Button installBtn = new Button(), cancelBtn = new Button(), browseBtn = new Button();
    readonly ProgressBar bar = new ProgressBar();
    readonly Label status = new Label();

    public SetupForm(Setup.Options o)
    {
        opts = o;
        Text = "NeoBinz " + Setup.Version + " installieren";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Segoe UI", 9.75f);
        ClientSize = new Size(560, 406);
        BackColor = Color.White;
        try { Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location); } catch { }

        var head = new Panel { Dock = DockStyle.Top, Height = 78, BackColor = Color.FromArgb(47, 95, 230) };
        var title = new Label { Text = "NeoBinz", ForeColor = Color.White, Font = new Font("Segoe UI Semibold", 18f), AutoSize = true, Location = new Point(20, 10) };
        var sub = new Label { Text = "Usenet-Downloader für NZB-Dateien – Version " + Setup.Version, ForeColor = Color.FromArgb(225, 232, 255), AutoSize = true, Location = new Point(23, 48) };
        head.Controls.Add(title); head.Controls.Add(sub);
        Controls.Add(head);

        var lbl = new Label { Text = "Installationsordner (keine Administratorrechte nötig):", AutoSize = true, Location = new Point(20, 96) };
        dirBox.SetBounds(20, 120, 420, 26); dirBox.Text = o.Dir;
        browseBtn.Text = "Ändern …"; browseBtn.SetBounds(450, 119, 90, 28);
        browseBtn.Click += (s, e) =>
        {
            using (var d = new FolderBrowserDialog { Description = "Ordner für NeoBinz wählen", SelectedPath = dirBox.Text })
                if (d.ShowDialog(this) == DialogResult.OK) dirBox.Text = Path.Combine(d.SelectedPath, "NeoBinz");
        };
        desktop.Text = "Verknüpfung auf dem Desktop"; desktop.Checked = o.Desktop; desktop.SetBounds(20, 162, 500, 24);
        assoc.Text = "NZB-Dateien (.nzb) per Doppelklick mit NeoBinz öffnen"; assoc.Checked = o.Assoc; assoc.SetBounds(20, 188, 500, 24);
        nzblnk.Text = "NZB-Links (nzblnk:) aus dem Browser mit NeoBinz öffnen"; nzblnk.Checked = o.Nzblnk; nzblnk.SetBounds(20, 214, 500, 24);
        autostart.Text = "Mit Windows starten (lädt im Hintergrund weiter)"; autostart.Checked = o.Autostart; autostart.SetBounds(20, 240, 500, 24);
        start.Text = "NeoBinz nach der Installation starten"; start.Checked = o.Start; start.SetBounds(20, 266, 500, 24);
        bar.SetBounds(20, 306, 520, 14); bar.Style = ProgressBarStyle.Marquee; bar.Visible = false;
        status.SetBounds(20, 324, 520, 22); status.ForeColor = Color.DimGray;
        installBtn.Text = "Installieren"; installBtn.SetBounds(330, 358, 110, 32);
        cancelBtn.Text = "Abbrechen"; cancelBtn.SetBounds(450, 358, 90, 32);
        cancelBtn.Click += (s, e) => Close();
        installBtn.Click += (s, e) => DoInstall();
        AcceptButton = installBtn; CancelButton = cancelBtn;
        foreach (Control c in new Control[] { lbl, dirBox, browseBtn, desktop, assoc, nzblnk, autostart, start, bar, status, installBtn, cancelBtn }) Controls.Add(c);
    }

    void DoInstall()
    {
        opts.Dir = dirBox.Text.Trim();
        opts.Desktop = desktop.Checked; opts.Assoc = assoc.Checked; opts.Start = start.Checked; opts.Autostart = autostart.Checked; opts.Nzblnk = nzblnk.Checked;
        if (opts.Dir.Length < 4 || !Path.IsPathRooted(opts.Dir)) { MessageBox.Show(this, "Bitte einen vollständigen Ordnerpfad angeben.", Text); return; }
        foreach (Control c in Controls) if (c is CheckBox || c is TextBox || c is Button) c.Enabled = false;
        bar.Visible = true;
        var t = new Thread(() =>
        {
            try
            {
                Setup.Install(opts, msg => BeginInvoke(new Action(() => status.Text = msg)));
                BeginInvoke(new Action(() =>
                {
                    bar.Visible = false;
                    status.Text = "Fertig.";
                    MessageBox.Show(this, "NeoBinz wurde installiert.\n\nDu findest es im Startmenü" + (opts.Desktop ? " und auf dem Desktop" : "") + ".\n" +
                        (opts.Assoc ? "NZB-Dateien öffnen sich jetzt per Doppelklick in NeoBinz.\n" : "") +
                        (opts.Nzblnk ? "NZB-Links (nzblnk:) öffnen sich jetzt in NeoBinz.\n" : "") +
                        "\nDeinstallieren: Windows-Einstellungen → Apps → NeoBinz.", Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
                    Close();
                }));
            }
            catch (Exception ex)
            {
                BeginInvoke(new Action(() =>
                {
                    bar.Visible = false;
                    status.Text = "Fehler.";
                    MessageBox.Show(this, "Installation fehlgeschlagen:\n" + ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    foreach (Control c in Controls) c.Enabled = true;
                }));
            }
        });
        t.IsBackground = true;
        t.Start();
    }
}
#endif
