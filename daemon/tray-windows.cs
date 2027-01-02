using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Management;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Forms;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using Microsoft.Win32;

namespace NarwalTrayWin
{
    internal static class NativeMethods
    {
        public const uint ES_CONTINUOUS = 0x80000000;
        public const uint ES_SYSTEM_REQUIRED = 0x00000001;
        public const uint POWER_REQUEST_CONTEXT_VERSION = 0;
        public const uint POWER_REQUEST_CONTEXT_SIMPLE_STRING = 0x1;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct REASON_CONTEXT
        {
            public uint Version;
            public uint Flags;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string SimpleReasonString;
        }

        public enum POWER_REQUEST_TYPE : int
        {
            PowerRequestDisplayRequired = 0,
            PowerRequestSystemRequired = 1,
            PowerRequestAwayModeRequired = 2,
            PowerRequestExecutionRequired = 3
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr PowerCreateRequest(ref REASON_CONTEXT Context);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool PowerSetRequest(IntPtr PowerRequest, POWER_REQUEST_TYPE RequestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool PowerClearRequest(IntPtr PowerRequest, POWER_REQUEST_TYPE RequestType);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
    }

    internal static class Program
    {
        private const string RunRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);

        [STAThread]
        public static int Main(string[] args)
        {
            try
            {
                Console.OutputEncoding = Encoding.UTF8;
            }
            catch { }

            if (args != null && args.Length > 0)
            {
                string cmd = args[0];
                if (cmd == "--sleep-guard")
                {
                    return RunSleepGuard(args);
                }
                if (cmd == "--launch-daemon")
                {
                    return RunLaunchDaemon(args);
                }
                if (cmd == "--autostart-set")
                {
                    return RunAutostartSet(args);
                }
                if (cmd == "--autostart-remove")
                {
                    return RunAutostartRemove(args);
                }
                if (cmd == "--autostart-status")
                {
                    return RunAutostartStatus(args);
                }
                if (cmd == "--pid-cmdline")
                {
                    return RunPidCmdline(args);
                }
                if (cmd == "--stop-process")
                {
                    return RunStopProcess(args);
                }
                if (cmd == "--fs-drives")
                {
                    return RunFsDrives();
                }
                if (cmd == "--fs-drive-type")
                {
                    return RunFsDriveType(args);
                }
                if (cmd == "--fs-hidden")
                {
                    return RunFsHidden(args);
                }
                if (cmd == "--version")
                {
                    WriteJson(new Dictionary<string, object> { { "ok", true }, { "name", "narwal-tray-win32" } });
                    return 0;
                }
            }

            try
            {
                NativeMethods.SetProcessDPIAware();
            }
            catch { }

            return RunTrayApp();
        }

        private static string GetArg(string[] args, string flag)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
                {
                    return args[i + 1];
                }
            }
            return null;
        }

        private static bool HasFlag(string[] args, string flag)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private static void WriteJson(object obj)
        {
            byte[] bytes = Utf8NoBom.GetBytes(Json.Serialize(obj) + "\n");
            Stream stdout = Console.OpenStandardOutput();
            stdout.Write(bytes, 0, bytes.Length);
            stdout.Flush();
        }

        private static void WriteError(string msg)
        {
            WriteJson(new Dictionary<string, object>
            {
                { "ok", false },
                { "error", msg ?? "unknown-error" }
            });
        }

        /* ---------------- Sleep Guard ---------------- */

        private static int RunSleepGuard(string[] args)
        {
            int parentPid = 0;
            string rawPid = GetArg(args, "--parent-pid");
            if (!string.IsNullOrEmpty(rawPid))
            {
                int.TryParse(rawPid, out parentPid);
            }

            IntPtr powerReqHandle = IntPtr.Zero;
            bool execReqHeld = false;
            bool sysReqHeld = false;
            try
            {
                NativeMethods.REASON_CONTEXT ctx = new NativeMethods.REASON_CONTEXT();
                ctx.Version = NativeMethods.POWER_REQUEST_CONTEXT_VERSION;
                ctx.Flags = NativeMethods.POWER_REQUEST_CONTEXT_SIMPLE_STRING;
                ctx.SimpleReasonString = "Keep DeepSeek Harness reachable on AC power";
                IntPtr created = NativeMethods.PowerCreateRequest(ref ctx);
                if (created != IntPtr.Zero && created != new IntPtr(-1))
                {
                    powerReqHandle = created;
                }
            }
            catch { }

            Action updateAssertion = delegate
            {
                try
                {
                    if (SystemInformation.PowerStatus.PowerLineStatus == System.Windows.Forms.PowerLineStatus.Online)
                    {
                        NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS | NativeMethods.ES_SYSTEM_REQUIRED);
                        if (powerReqHandle != IntPtr.Zero)
                        {
                            if (!execReqHeld)
                            {
                                execReqHeld = NativeMethods.PowerSetRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestExecutionRequired);
                            }
                            if (!sysReqHeld)
                            {
                                sysReqHeld = NativeMethods.PowerSetRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestSystemRequired);
                            }
                        }
                    }
                    else
                    {
                        NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS);
                        if (powerReqHandle != IntPtr.Zero)
                        {
                            if (execReqHeld)
                            {
                                try { NativeMethods.PowerClearRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestExecutionRequired); } catch { }
                                execReqHeld = false;
                            }
                            if (sysReqHeld)
                            {
                                try { NativeMethods.PowerClearRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestSystemRequired); } catch { }
                                sysReqHeld = false;
                            }
                        }
                    }
                }
                catch { }
            };

            PowerModeChangedEventHandler handler = delegate(object s, PowerModeChangedEventArgs e)
            {
                if (e.Mode == PowerModes.StatusChange || e.Mode == PowerModes.Resume)
                {
                    updateAssertion();
                }
            };

            SystemEvents.PowerModeChanged += handler;
            try
            {
                updateAssertion();
                if (parentPid > 0)
                {
                    Process parent = null;
                    try
                    {
                        parent = Process.GetProcessById(parentPid);
                        if (parent.HasExited) return 0;
                    }
                    catch
                    {
                        return 0;
                    }

                    Thread watcher = new Thread(delegate()
                    {
                        try
                        {
                            parent.WaitForExit();
                        }
                        catch { }
                        try
                        {
                            System.Windows.Forms.Application.Exit();
                        }
                        catch { }
                    });
                    watcher.IsBackground = true;
                    watcher.Start();
                }

                System.Windows.Forms.Application.Run();
                return 0;
            }
            finally
            {
                try { SystemEvents.PowerModeChanged -= handler; } catch { }
                if (powerReqHandle != IntPtr.Zero)
                {
                    if (execReqHeld)
                    {
                        try { NativeMethods.PowerClearRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestExecutionRequired); } catch { }
                        execReqHeld = false;
                    }
                    if (sysReqHeld)
                    {
                        try { NativeMethods.PowerClearRequest(powerReqHandle, NativeMethods.POWER_REQUEST_TYPE.PowerRequestSystemRequired); } catch { }
                        sysReqHeld = false;
                    }
                    try { NativeMethods.CloseHandle(powerReqHandle); } catch { }
                    powerReqHandle = IntPtr.Zero;
                }
                try { NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS); } catch { }
            }
        }

        /* ---------------- Hidden Daemon Launcher ---------------- */

        private static int RunLaunchDaemon(string[] args)
        {
            try
            {
                string nodePath = GetArg(args, "--node");
                string cliPath = GetArg(args, "--cli");
                string daemonHome = GetArg(args, "--daemon-home");
                bool electronNode = HasFlag(args, "--electron-node");

                if (string.IsNullOrEmpty(nodePath) || string.IsNullOrEmpty(cliPath))
                {
                    WriteError("missing-node-or-cli");
                    return 2;
                }

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodePath;
                psi.Arguments = "\"" + cliPath + "\" start --foreground";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;

                if (!string.IsNullOrEmpty(daemonHome))
                {
                    psi.EnvironmentVariables["NARWAL_DAEMON_HOME"] = daemonHome;
                }
                if (electronNode)
                {
                    psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                }

                Process.Start(psi);
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        /* ---------------- Registry Run Autostart ---------------- */

        private static int RunAutostartSet(string[] args)
        {
            string name = GetArg(args, "--name");
            string value = GetArg(args, "--value");
            if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(value))
            {
                WriteError("missing-name-or-value");
                return 2;
            }
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RunRegPath))
                {
                    if (key == null)
                    {
                        WriteError("registry-open-failed");
                        return 1;
                    }
                    key.SetValue(name, value, RegistryValueKind.String);
                }
                WriteJson(new Dictionary<string, object> { { "ok", true }, { "name", name } });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        private static int RunAutostartRemove(string[] args)
        {
            string name = GetArg(args, "--name");
            if (string.IsNullOrEmpty(name))
            {
                WriteError("missing-name");
                return 2;
            }
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegPath, true))
                {
                    if (key != null)
                    {
                        key.DeleteValue(name, false);
                    }
                }
                WriteJson(new Dictionary<string, object> { { "ok", true }, { "name", name } });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        private static int RunAutostartStatus(string[] args)
        {
            string name = GetArg(args, "--name");
            if (string.IsNullOrEmpty(name))
            {
                WriteError("missing-name");
                return 2;
            }
            try
            {
                string val = null;
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegPath, false))
                {
                    if (key != null)
                    {
                        object raw = key.GetValue(name, null);
                        if (raw != null)
                        {
                            val = raw.ToString();
                        }
                    }
                }
                WriteJson(new Dictionary<string, object>
                {
                    { "ok", true },
                    { "installed", !string.IsNullOrEmpty(val) },
                    { "value", val }
                });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        /* ---------------- Native Process Inspection / Graceful Stop ---------------- */

        private static int RunPidCmdline(string[] args)
        {
            int pid = 0;
            string rawPid = GetArg(args, "--pid");
            if (string.IsNullOrEmpty(rawPid) || !int.TryParse(rawPid, out pid) || pid <= 0)
            {
                WriteError("invalid-pid");
                return 2;
            }
            string cmdLine = "";
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + pid))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        object raw = obj["CommandLine"];
                        if (raw != null)
                        {
                            cmdLine = raw.ToString();
                            break;
                        }
                    }
                }
            }
            catch
            {
                try
                {
                    Process p = Process.GetProcessById(pid);
                    if (p.MainModule != null)
                    {
                        cmdLine = p.MainModule.FileName ?? "";
                    }
                }
                catch { }
            }
            WriteJson(new Dictionary<string, object> { { "ok", true }, { "commandLine", cmdLine } });
            return 0;
        }

        private static int RunStopProcess(string[] args)
        {
            string exeName = GetArg(args, "--name");
            string rawPid = GetArg(args, "--pid");
            bool force = HasFlag(args, "--force");
            int targetPid = 0;
            if (!string.IsNullOrEmpty(rawPid))
            {
                int.TryParse(rawPid, out targetPid);
            }

            List<Process> targets = new List<Process>();
            if (targetPid > 0)
            {
                try { targets.Add(Process.GetProcessById(targetPid)); } catch { }
            }
            else if (!string.IsNullOrEmpty(exeName))
            {
                string procName = exeName;
                if (procName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                {
                    procName = procName.Substring(0, procName.Length - 4);
                }
                try { targets.AddRange(Process.GetProcessesByName(procName)); } catch { }
            }

            int signaled = 0;
            foreach (Process p in targets)
            {
                try
                {
                    if (p.HasExited) continue;
                    if (!force && p.MainWindowHandle != IntPtr.Zero)
                    {
                        if (p.CloseMainWindow())
                        {
                            signaled++;
                            continue;
                        }
                    }
                    p.Kill();
                    signaled++;
                }
                catch { }
            }

            WriteJson(new Dictionary<string, object> { { "ok", true }, { "count", signaled } });
            return 0;
        }

        /* ---------------- Native Filesystem Queries ---------------- */

        private static int RunFsDrives()
        {
            try
            {
                List<string> drives = new List<string>();
                foreach (DriveInfo d in DriveInfo.GetDrives())
                {
                    if (d.DriveType == DriveType.Fixed || d.DriveType == DriveType.Removable)
                    {
                        drives.Add(d.Name);
                    }
                }
                WriteJson(new Dictionary<string, object> { { "ok", true }, { "drives", drives } });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        private static int RunFsDriveType(string[] args)
        {
            string path = GetArg(args, "--path");
            if (string.IsNullOrEmpty(path))
            {
                WriteError("missing-path");
                return 2;
            }
            try
            {
                DriveInfo info = new DriveInfo(path);
                string dt = info.DriveType.ToString().ToLowerInvariant();
                WriteJson(new Dictionary<string, object> { { "ok", true }, { "driveType", dt } });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        private static int RunFsHidden(string[] args)
        {
            string path = GetArg(args, "--path");
            if (string.IsNullOrEmpty(path))
            {
                WriteError("missing-path");
                return 2;
            }
            try
            {
                List<string> hidden = new List<string>();
                DirectoryInfo di = new DirectoryInfo(path);
                if (di.Exists)
                {
                    FileAttributes mask = FileAttributes.Hidden | FileAttributes.System;
                    foreach (FileSystemInfo entry in di.GetFileSystemInfos())
                    {
                        if ((entry.Attributes & mask) != 0)
                        {
                            hidden.Add(entry.Name);
                        }
                    }
                }
                WriteJson(new Dictionary<string, object> { { "ok", true }, { "hidden", hidden } });
                return 0;
            }
            catch (Exception ex)
            {
                WriteError(ex.Message);
                return 1;
            }
        }

        /* ---------------- Native WPF Fluent Tray App ---------------- */

        private static int RunTrayApp()
        {
            string ipcUrl = Environment.GetEnvironmentVariable("NARWAL_IPC_URL");
            string ipcToken = Environment.GetEnvironmentVariable("NARWAL_IPC_TOKEN");
            string iconPath = Environment.GetEnvironmentVariable("NARWAL_TRAY_ICON");
            string envLocale = Environment.GetEnvironmentVariable("NARWAL_TRAY_LOCALE");

            if (string.IsNullOrWhiteSpace(ipcUrl) || string.IsNullOrWhiteSpace(ipcToken))
            {
                Console.Error.WriteLine("narwal-tray: missing NARWAL_IPC_URL or NARWAL_IPC_TOKEN");
                return 2;
            }

            string locale = CultureInfo.CurrentUICulture.Name;
            if (string.IsNullOrWhiteSpace(locale))
            {
                locale = !string.IsNullOrWhiteSpace(envLocale) ? envLocale : "en";
            }

            using (TrayController controller = new TrayController(ipcUrl.TrimEnd('/'), ipcToken, iconPath, locale))
            {
                return controller.Run();
            }
        }
    }

    internal sealed class Palette
    {
        public string Bg;
        public string Border;
        public string Separator;
        public string Text;
        public string Secondary;
        public string Hover;
        public string Accent;
        public string AccentText;
        public string TrackOff;
        public string TrackOffBorder;
        public string ThumbOff;
        public string ThumbOn;
        public string DotLan;
        public string DotRelay;
        public string DotOffline;
        public string QuitHover;
        public string QuitText;
        public double ShadowOpacity;
    }

    internal sealed class TrayController : IDisposable
    {
        private readonly string _ipcUrl;
        private readonly string _iconPath;
        private readonly string _encodedLocale;
        private readonly HttpClient _http;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly BrushConverter _brushConverter = new BrushConverter();
        private readonly Dictionary<string, SolidColorBrush> _brushes = new Dictionary<string, SolidColorBrush>();
        private readonly Dictionary<string, ControlTemplate> _btnTemplates = new Dictionary<string, ControlTemplate>();
        private readonly System.Windows.Media.FontFamily _font = new System.Windows.Media.FontFamily("Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI");
        private readonly Dictionary<string, System.Windows.Controls.CheckBox> _switchControls = new Dictionary<string, System.Windows.Controls.CheckBox>();
        private readonly Dictionary<string, int> _inFlightSeq = new Dictionary<string, int>();
        private readonly Dictionary<string, bool> _inFlightTarget = new Dictionary<string, bool>();

        private System.Windows.Application _app;
        private NotifyIcon _notifyIcon;
        private Window _flyout;
        private Border _cardHost;
        private DropShadowEffect _shadow;
        private StackPanel _contentStack;
        private TextBlock _subtitleTb;
        private BitmapImage _headerIcon;
        private DispatcherTimer _pollTimer;
        private PowerModeChangedEventHandler _powerHandler;

        private string _cachedThemeKey = "";
        private Palette _cachedPalette;
        private Style _cachedToggleStyle;
        private string _renderedStructureKey = "";
        private Dictionary<string, object> _lastTray;
        private DateTime _lastClosedAt = DateTime.MinValue;
        private bool _statusPollInFlight;
        private int _failures;
        private int _switchSeq;
        private bool _quitting;

        public TrayController(string ipcUrl, string ipcToken, string iconPath, string locale)
        {
            _ipcUrl = ipcUrl;
            _iconPath = iconPath;
            _encodedLocale = Uri.EscapeDataString(locale);

            HttpClientHandler handler = new HttpClientHandler();
            handler.UseProxy = false;
            _http = new HttpClient(handler);
            _http.Timeout = TimeSpan.FromSeconds(100);
            _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ipcToken);
            _http.DefaultRequestHeaders.TryAddWithoutValidation("Accept-Language", locale);
        }

        public int Run()
        {
            _app = System.Windows.Application.Current;
            if (_app == null) _app = new System.Windows.Application();
            _app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

            _headerIcon = LoadHeaderIcon();

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Text = "Narwal";
            _notifyIcon.Icon = LoadTrayIcon();
            _notifyIcon.Visible = true;
            _notifyIcon.MouseUp += OnNotifyIconMouseUp;

            BuildWindow();

            _powerHandler = delegate(object sender, PowerModeChangedEventArgs e)
            {
                if (e.Mode == PowerModes.Resume)
                {
                    PostActionFireAndForget("system-wake", null, 15, null);
                }
            };
            SystemEvents.PowerModeChanged += _powerHandler;

            _pollTimer = new DispatcherTimer();
            _pollTimer.Interval = TimeSpan.FromSeconds(30);
            _pollTimer.Tick += delegate { PollStatusAsync(); };
            _pollTimer.Start();

            PollStatusAsync();
            _app.Run();
            return 0;
        }

        private Icon LoadTrayIcon()
        {
            try
            {
                if (!string.IsNullOrEmpty(_iconPath) && File.Exists(_iconPath))
                {
                    return new Icon(_iconPath);
                }
            }
            catch { }
            try
            {
                string self = Assembly.GetExecutingAssembly().Location;
                if (!string.IsNullOrEmpty(self) && File.Exists(self))
                {
                    Icon embedded = Icon.ExtractAssociatedIcon(self);
                    if (embedded != null) return embedded;
                }
            }
            catch { }
            return SystemIcons.Application;
        }

        private BitmapImage LoadHeaderIcon()
        {
            try
            {
                Icon ico = null;
                if (!string.IsNullOrEmpty(_iconPath) && File.Exists(_iconPath))
                {
                    ico = new Icon(_iconPath, 32, 32);
                }
                else
                {
                    string self = Assembly.GetExecutingAssembly().Location;
                    if (!string.IsNullOrEmpty(self) && File.Exists(self))
                    {
                        ico = Icon.ExtractAssociatedIcon(self);
                    }
                }
                if (ico == null) return null;
                using (ico)
                using (Bitmap gdi = ico.ToBitmap())
                using (MemoryStream ms = new MemoryStream())
                {
                    gdi.Save(ms, ImageFormat.Png);
                    ms.Position = 0;
                    BitmapImage bmp = new BitmapImage();
                    bmp.BeginInit();
                    bmp.StreamSource = ms;
                    bmp.CacheOption = BitmapCacheOption.OnLoad;
                    bmp.EndInit();
                    bmp.Freeze();
                    return bmp;
                }
            }
            catch
            {
                return null;
            }
        }

        private void BuildWindow()
        {
            _flyout = new Window();
            _flyout.Width = 292;
            _flyout.SizeToContent = SizeToContent.Height;
            _flyout.WindowStyle = WindowStyle.None;
            _flyout.AllowsTransparency = true;
            _flyout.Background = System.Windows.Media.Brushes.Transparent;
            _flyout.ShowInTaskbar = false;
            _flyout.Topmost = true;
            _flyout.ResizeMode = ResizeMode.NoResize;
            _flyout.ShowActivated = true;
            _flyout.UseLayoutRounding = true;
            _flyout.SnapsToDevicePixels = true;

            _cardHost = new Border();
            _cardHost.Margin = new Thickness(12);
            _cardHost.CornerRadius = new CornerRadius(12);
            _cardHost.BorderThickness = new Thickness(1);
            _cardHost.Padding = new Thickness(8, 10, 8, 8);

            _shadow = new DropShadowEffect();
            _shadow.BlurRadius = 20;
            _shadow.ShadowDepth = 4;
            _shadow.Direction = 270;
            _shadow.Color = Colors.Black;
            _cardHost.Effect = _shadow;

            _contentStack = new StackPanel();
            _cardHost.Child = _contentStack;
            _flyout.Content = _cardHost;

            _flyout.Deactivated += delegate { HideFlyout(); };
            _flyout.PreviewKeyDown += delegate(object sender, System.Windows.Input.KeyEventArgs e)
            {
                if (e.Key == Key.Escape)
                {
                    HideFlyout();
                    e.Handled = true;
                }
            };
        }

        private void OnNotifyIconMouseUp(object sender, System.Windows.Forms.MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left || e.Button == MouseButtons.Right)
            {
                ShowFlyout();
            }
        }

        private void HideFlyout()
        {
            if (_flyout != null && _flyout.IsVisible)
            {
                _flyout.Hide();
                _lastClosedAt = DateTime.UtcNow;
            }
        }

        private void ShowFlyout()
        {
            if (_flyout.IsVisible)
            {
                HideFlyout();
                return;
            }
            if ((DateTime.UtcNow - _lastClosedAt).TotalMilliseconds < 220)
            {
                return;
            }
            if (_lastTray != null)
            {
                ApplyModel(_lastTray);
            }
            _flyout.Opacity = 0;
            _flyout.Left = -10000;
            _flyout.Top = -10000;
            _flyout.Show();
            PositionFlyout();
            _flyout.Opacity = 1;
            _flyout.Activate();
            PollStatusAsync();
        }

        private void PositionFlyout()
        {
            double dpiX = 1.0;
            try
            {
                PresentationSource src = PresentationSource.FromVisual(_flyout);
                if (src != null && src.CompositionTarget != null)
                {
                    dpiX = src.CompositionTarget.TransformFromDevice.M11;
                }
            }
            catch { }

            System.Drawing.Point cursor = System.Windows.Forms.Cursor.Position;
            double cursorX = cursor.X * dpiX;
            Rect work = SystemParameters.WorkArea;

            _flyout.UpdateLayout();
            double h = _flyout.ActualHeight;
            if (h <= 40)
            {
                _cardHost.Measure(new System.Windows.Size(_flyout.Width, double.PositiveInfinity));
                h = _cardHost.DesiredSize.Height + 24;
            }

            double left = cursorX - (_flyout.Width / 2.0);
            double minLeft = work.Left + 4;
            double maxLeft = work.Right - _flyout.Width + 4;
            if (left < minLeft) left = minLeft;
            if (left > maxLeft) left = maxLeft;

            double top = work.Bottom - h + 4;
            if (top < work.Top) top = work.Top;

            _flyout.Left = left;
            _flyout.Top = top;
        }

        private bool IsLightTheme()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", false))
                {
                    if (key != null)
                    {
                        object v = key.GetValue("AppsUseLightTheme", 0);
                        return Convert.ToInt32(v) == 1;
                    }
                }
            }
            catch { }
            return false;
        }

        private SolidColorBrush GetBrush(string hex)
        {
            SolidColorBrush b;
            if (_brushes.TryGetValue(hex, out b)) return b;
            b = (SolidColorBrush)_brushConverter.ConvertFromString(hex);
            if (b != null && b.CanFreeze) b.Freeze();
            _brushes[hex] = b;
            return b;
        }

        private string EnsureTheme()
        {
            bool light = IsLightTheme();
            string key = light ? "light" : "dark";
            if (key == _cachedThemeKey && _cachedPalette != null && _cachedToggleStyle != null)
            {
                return key;
            }
            _cachedThemeKey = key;
            _btnTemplates.Clear();
            Palette p = new Palette();
            if (light)
            {
                p.Bg = "#F9F9F9";
                p.Border = "#DEDEDE";
                p.Separator = "#E6E6E6";
                p.Text = "#1A1A1A";
                p.Secondary = "#6B6B6B";
                p.Hover = "#ECECEC";
                p.Accent = "#34C759";
                p.AccentText = "#005A9E";
                p.TrackOff = "#DCDCDC";
                p.TrackOffBorder = "#9E9E9E";
                p.ThumbOff = "#5E5E5E";
                p.ThumbOn = "#FFFFFF";
                p.DotLan = "#107C10";
                p.DotRelay = "#0067C0";
                p.DotOffline = "#8A8886";
                p.QuitHover = "#FDECEC";
                p.QuitText = "#C42B1C";
                p.ShadowOpacity = 0.18;
            }
            else
            {
                p.Bg = "#2C2C2C";
                p.Border = "#444444";
                p.Separator = "#3E3E3E";
                p.Text = "#FFFFFF";
                p.Secondary = "#A8A8A8";
                p.Hover = "#383838";
                p.Accent = "#34C759";
                p.AccentText = "#60CDFF";
                p.TrackOff = "#3A3A3A";
                p.TrackOffBorder = "#8C8C8C";
                p.ThumbOff = "#D0D0D0";
                p.ThumbOn = "#FFFFFF";
                p.DotLan = "#34C759";
                p.DotRelay = "#60CDFF";
                p.DotOffline = "#8E8E93";
                p.QuitHover = "#422B2B";
                p.QuitText = "#FF7B72";
                p.ShadowOpacity = 0.35;
            }
            _cachedPalette = p;

            string toggleXaml =
                "<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" " +
                "xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" TargetType=\"CheckBox\">" +
                "<Setter Property=\"Cursor\" Value=\"Hand\"/>" +
                "<Setter Property=\"VerticalAlignment\" Value=\"Center\"/>" +
                "<Setter Property=\"Template\"><Setter.Value><ControlTemplate TargetType=\"CheckBox\">" +
                "<Border x:Name=\"Track\" Width=\"36\" Height=\"18\" CornerRadius=\"9\" Background=\"" + p.TrackOff + "\" BorderBrush=\"" + p.TrackOffBorder + "\" BorderThickness=\"1\">" +
                "<Ellipse x:Name=\"Thumb\" Width=\"12\" Height=\"12\" Fill=\"" + p.ThumbOff + "\" HorizontalAlignment=\"Left\" Margin=\"2,0,0,0\" VerticalAlignment=\"Center\"/></Border>" +
                "<ControlTemplate.Triggers>" +
                "<Trigger Property=\"IsChecked\" Value=\"True\">" +
                "<Setter TargetName=\"Track\" Property=\"Background\" Value=\"" + p.Accent + "\"/>" +
                "<Setter TargetName=\"Track\" Property=\"BorderBrush\" Value=\"" + p.Accent + "\"/>" +
                "<Setter TargetName=\"Thumb\" Property=\"Fill\" Value=\"" + p.ThumbOn + "\"/>" +
                "<Setter TargetName=\"Thumb\" Property=\"HorizontalAlignment\" Value=\"Right\"/>" +
                "<Setter TargetName=\"Thumb\" Property=\"Margin\" Value=\"0,0,2,0\"/></Trigger>" +
                "<Trigger Property=\"IsEnabled\" Value=\"False\"><Setter Property=\"Opacity\" Value=\"0.45\"/></Trigger>" +
                "</ControlTemplate.Triggers></ControlTemplate></Setter.Value></Setter></Style>";
            _cachedToggleStyle = (Style)XamlReader.Parse(toggleXaml);
            return key;
        }

        private ControlTemplate GetButtonTemplate(string hoverHex)
        {
            ControlTemplate tpl;
            if (_btnTemplates.TryGetValue(hoverHex, out tpl)) return tpl;
            string xaml =
                "<ControlTemplate xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" " +
                "xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" TargetType=\"Button\">" +
                "<Border x:Name=\"Bg\" CornerRadius=\"6\" Background=\"Transparent\" Padding=\"10,7\" Margin=\"0,1\">" +
                "<ContentPresenter HorizontalAlignment=\"Stretch\" VerticalAlignment=\"Center\"/></Border>" +
                "<ControlTemplate.Triggers>" +
                "<Trigger Property=\"IsMouseOver\" Value=\"True\"><Setter TargetName=\"Bg\" Property=\"Background\" Value=\"" + hoverHex + "\"/></Trigger>" +
                "<Trigger Property=\"IsEnabled\" Value=\"False\"><Setter Property=\"Opacity\" Value=\"0.5\"/></Trigger>" +
                "</ControlTemplate.Triggers></ControlTemplate>";
            tpl = (ControlTemplate)XamlReader.Parse(xaml);
            _btnTemplates[hoverHex] = tpl;
            return tpl;
        }

        private static string GetStr(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null) return val.ToString();
            return "";
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                if (val is bool) return (bool)val;
                bool b;
                if (bool.TryParse(val.ToString(), out b)) return b;
            }
            return fallback;
        }

        private static List<Dictionary<string, object>> GetItems(Dictionary<string, object> tray)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            object raw;
            if (tray == null || !tray.TryGetValue("items", out raw) || raw == null) return list;
            object[] arr = raw as object[];
            if (arr != null)
            {
                foreach (object o in arr)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d != null) list.Add(d);
                }
                return list;
            }
            System.Collections.ArrayList al = raw as System.Collections.ArrayList;
            if (al != null)
            {
                foreach (object o in al)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d != null) list.Add(d);
                }
            }
            return list;
        }

        private string ComputeStructureKey(Dictionary<string, object> tray, string themeKey, List<Dictionary<string, object>> items)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(themeKey).Append('|').Append(GetStr(tray, "title"));
            foreach (Dictionary<string, object> item in items)
            {
                string kind = GetStr(item, "kind");
                sb.Append('|').Append(GetStr(item, "id")).Append(':').Append(kind).Append(':').Append(GetStr(item, "label"));
                if (kind != "switch")
                {
                    sb.Append(':').Append(GetStr(item, "connectionMode")).Append(':').Append(GetStr(item, "statusText")).Append(':').Append(GetBool(item, "enabled", false));
                }
            }
            return sb.ToString();
        }

        private void ApplyModel(Dictionary<string, object> tray)
        {
            if (tray == null) return;
            string themeKey = EnsureTheme();
            Palette p = _cachedPalette;
            List<Dictionary<string, object>> items = GetItems(tray);
            string structKey = ComputeStructureKey(tray, themeKey, items);

            // In-place update path: zero control teardown while structure & theme are unchanged.
            if (structKey == _renderedStructureKey && _contentStack.Children.Count > 0)
            {
                if (_subtitleTb != null) _subtitleTb.Text = GetStr(tray, "statusText");
                foreach (Dictionary<string, object> item in items)
                {
                    if (GetStr(item, "kind") != "switch") continue;
                    string swId = GetStr(item, "id");
                    if (_inFlightSeq.ContainsKey(swId)) continue;
                    System.Windows.Controls.CheckBox cb;
                    if (_switchControls.TryGetValue(swId, out cb))
                    {
                        bool desired = GetBool(item, "checked", false);
                        if ((cb.IsChecked == true) != desired) cb.IsChecked = desired;
                        bool en = GetBool(item, "enabled", true);
                        if (cb.IsEnabled != en) cb.IsEnabled = en;
                    }
                }
                return;
            }

            _renderedStructureKey = structKey;
            _switchControls.Clear();
            _subtitleTb = null;

            _cardHost.Background = GetBrush(p.Bg);
            _cardHost.BorderBrush = GetBrush(p.Border);
            _shadow.Opacity = p.ShadowOpacity;
            _contentStack.Children.Clear();

            // Header
            Grid header = new Grid();
            header.Margin = new Thickness(6, 2, 6, 6);
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            if (_headerIcon != null)
            {
                Border iconBorder = new Border();
                iconBorder.Width = 24;
                iconBorder.Height = 24;
                iconBorder.CornerRadius = new CornerRadius(5);
                iconBorder.Margin = new Thickness(0, 0, 9, 0);
                iconBorder.VerticalAlignment = VerticalAlignment.Center;
                iconBorder.ClipToBounds = true;
                ImageBrush ib = new ImageBrush(_headerIcon);
                ib.Stretch = Stretch.UniformToFill;
                iconBorder.Background = ib;
                Grid.SetColumn(iconBorder, 0);
                header.Children.Add(iconBorder);
            }

            StackPanel titleStack = new StackPanel();
            titleStack.VerticalAlignment = VerticalAlignment.Center;
            TextBlock titleTb = new TextBlock();
            string titleStr = GetStr(tray, "title");
            titleTb.Text = string.IsNullOrEmpty(titleStr) ? "Narwal" : titleStr;
            titleTb.FontFamily = _font;
            titleTb.FontSize = 13.5;
            titleTb.FontWeight = FontWeights.SemiBold;
            titleTb.Foreground = GetBrush(p.Text);
            titleStack.Children.Add(titleTb);

            _subtitleTb = new TextBlock();
            _subtitleTb.Text = GetStr(tray, "statusText");
            _subtitleTb.FontFamily = _font;
            _subtitleTb.FontSize = 11;
            _subtitleTb.Foreground = GetBrush(p.Secondary);
            _subtitleTb.TextTrimming = TextTrimming.CharacterEllipsis;
            titleStack.Children.Add(_subtitleTb);

            Grid.SetColumn(titleStack, 1);
            header.Children.Add(titleStack);
            _contentStack.Children.Add(header);

            foreach (Dictionary<string, object> item in items)
            {
                if (GetBool(item, "separator", false))
                {
                    Border sep = new Border();
                    sep.Height = 1;
                    sep.Margin = new Thickness(6, 7, 6, 6);
                    sep.Background = GetBrush(p.Separator);
                    _contentStack.Children.Add(sep);
                    continue;
                }

                string kind = GetStr(item, "kind");
                string label = GetStr(item, "label");

                if (kind == "hint")
                {
                    TextBlock hint = new TextBlock();
                    hint.Text = label;
                    hint.FontFamily = _font;
                    hint.FontSize = 11.5;
                    hint.LineHeight = 16;
                    hint.Foreground = GetBrush(p.Secondary);
                    hint.TextWrapping = TextWrapping.Wrap;
                    hint.Margin = new Thickness(6, 0, 6, 2);
                    _contentStack.Children.Add(hint);
                }
                else if (kind == "header")
                {
                    TextBlock hdr = new TextBlock();
                    hdr.Text = label;
                    hdr.FontFamily = _font;
                    hdr.FontSize = 11;
                    hdr.FontWeight = FontWeights.SemiBold;
                    hdr.Foreground = GetBrush(p.Secondary);
                    hdr.Margin = new Thickness(6, 0, 6, 4);
                    _contentStack.Children.Add(hdr);
                }
                else if (kind == "empty")
                {
                    TextBlock emp = new TextBlock();
                    emp.Text = label;
                    emp.FontFamily = _font;
                    emp.FontSize = 12;
                    emp.Foreground = GetBrush(p.Secondary);
                    emp.Margin = new Thickness(8, 3, 8, 3);
                    _contentStack.Children.Add(emp);
                }
                else if (kind == "device")
                {
                    Grid row = new Grid();
                    row.Margin = new Thickness(8, 4, 8, 4);
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

                    string mode = GetStr(item, "connectionMode");
                    string dotHex = mode == "lan" ? p.DotLan : (mode == "relay" ? p.DotRelay : p.DotOffline);
                    Ellipse dot = new Ellipse();
                    dot.Width = 7;
                    dot.Height = 7;
                    dot.Fill = GetBrush(dotHex);
                    dot.VerticalAlignment = VerticalAlignment.Center;
                    dot.Margin = new Thickness(0, 0, 8, 0);
                    Grid.SetColumn(dot, 0);
                    row.Children.Add(dot);

                    bool connected = GetBool(item, "connected", false);
                    TextBlock nameTb = new TextBlock();
                    nameTb.Text = label;
                    nameTb.FontFamily = _font;
                    nameTb.FontSize = 12.5;
                    nameTb.Foreground = GetBrush(connected ? p.Text : p.Secondary);
                    nameTb.TextTrimming = TextTrimming.CharacterEllipsis;
                    nameTb.VerticalAlignment = VerticalAlignment.Center;
                    Grid.SetColumn(nameTb, 1);
                    row.Children.Add(nameTb);

                    string statusText = GetStr(item, "statusText");
                    if (!string.IsNullOrEmpty(statusText))
                    {
                        TextBlock badgeTb = new TextBlock();
                        badgeTb.Text = statusText;
                        badgeTb.FontFamily = _font;
                        badgeTb.FontSize = 11;
                        badgeTb.FontWeight = FontWeights.Medium;
                        badgeTb.Foreground = GetBrush((mode == "lan" || mode == "relay") ? dotHex : p.Secondary);
                        badgeTb.Margin = new Thickness(8, 0, 0, 0);
                        badgeTb.VerticalAlignment = VerticalAlignment.Center;
                        Grid.SetColumn(badgeTb, 2);
                        row.Children.Add(badgeTb);
                    }
                    _contentStack.Children.Add(row);
                }
                else if (kind == "switch")
                {
                    Grid row = new Grid();
                    row.Margin = new Thickness(8, 4, 6, 4);
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

                    TextBlock lbl = new TextBlock();
                    lbl.Text = label;
                    lbl.FontFamily = _font;
                    lbl.FontSize = 12.5;
                    lbl.Foreground = GetBrush(p.Text);
                    lbl.TextTrimming = TextTrimming.CharacterEllipsis;
                    lbl.VerticalAlignment = VerticalAlignment.Center;
                    lbl.Margin = new Thickness(0, 0, 10, 0);
                    Grid.SetColumn(lbl, 0);
                    row.Children.Add(lbl);

                    string swId = GetStr(item, "id");
                    string actionName = GetStr(item, "action");
                    System.Windows.Controls.CheckBox cb = new System.Windows.Controls.CheckBox();
                    cb.Style = _cachedToggleStyle;
                    bool inFlightVal;
                    cb.IsChecked = _inFlightTarget.TryGetValue(swId, out inFlightVal)
                        ? inFlightVal
                        : GetBool(item, "checked", false);
                    cb.IsEnabled = GetBool(item, "enabled", true);

                    cb.Click += delegate
                    {
                        bool target = cb.IsChecked == true;
                        bool prev = !target;
                        int seq = ++_switchSeq;
                        _inFlightSeq[swId] = seq;
                        _inFlightTarget[swId] = target;
                        SetCachedSwitchState(swId, target);

                        PostActionFireAndForget(actionName, target, 15, delegate(bool ok)
                        {
                            int curSeq;
                            if (!_inFlightSeq.TryGetValue(swId, out curSeq) || curSeq != seq) return;
                            _inFlightSeq.Remove(swId);
                            _inFlightTarget.Remove(swId);
                            if (!ok)
                            {
                                SetCachedSwitchState(swId, prev);
                                System.Windows.Controls.CheckBox curCb;
                                if (_switchControls.TryGetValue(swId, out curCb))
                                {
                                    curCb.IsChecked = prev;
                                }
                            }
                            PollStatusAsync();
                        });
                    };

                    _switchControls[swId] = cb;
                    Grid.SetColumn(cb, 1);
                    row.Children.Add(cb);
                    _contentStack.Children.Add(row);
                }
                else if (kind == "action")
                {
                    string actionName = GetStr(item, "action");
                    bool enabled = GetBool(item, "enabled", true) && !string.IsNullOrEmpty(actionName);
                    bool isQuit = actionName == "quit-daemon";

                    System.Windows.Controls.Button btn = new System.Windows.Controls.Button();
                    btn.Cursor = System.Windows.Input.Cursors.Hand;
                    btn.IsEnabled = enabled;
                    btn.HorizontalContentAlignment = System.Windows.HorizontalAlignment.Stretch;
                    btn.Background = System.Windows.Media.Brushes.Transparent;
                    btn.BorderThickness = new Thickness(0);
                    btn.Padding = new Thickness(0);
                    btn.Template = GetButtonTemplate(isQuit ? p.QuitHover : p.Hover);

                    TextBlock tb = new TextBlock();
                    tb.Text = label;
                    tb.FontFamily = _font;
                    tb.FontSize = 12.5;
                    tb.FontWeight = isQuit ? FontWeights.Normal : FontWeights.SemiBold;
                    tb.Foreground = GetBrush(isQuit ? p.QuitText : p.AccentText);
                    tb.TextTrimming = TextTrimming.CharacterEllipsis;
                    btn.Content = tb;

                    if (enabled)
                    {
                        btn.Click += delegate
                        {
                            btn.IsEnabled = false;
                            if (isQuit)
                            {
                                HideFlyout();
                                PostActionFireAndForget("quit-daemon", null, 3, delegate { ExitTray(); });
                                return;
                            }
                            int timeout = actionName == "apply-plugin-update" ? 90 : 15;
                            PostActionFireAndForget(actionName, null, timeout, delegate { PollStatusAsync(); });
                        };
                    }
                    _contentStack.Children.Add(btn);
                }
            }
        }

        private void SetCachedSwitchState(string swId, bool value)
        {
            if (_lastTray == null) return;
            foreach (Dictionary<string, object> item in GetItems(_lastTray))
            {
                if (GetStr(item, "id") == swId)
                {
                    item["checked"] = value;
                    break;
                }
            }
        }

        private void PollStatusAsync()
        {
            if (_quitting || _statusPollInFlight) return;
            _statusPollInFlight = true;
            string url = _ipcUrl + "/v1/status?locale=" + _encodedLocale;
            CancellationTokenSource cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            _http.GetAsync(url, cts.Token).ContinueWith(delegate(Task<HttpResponseMessage> t)
            {
                Dictionary<string, object> tray = null;
                bool success = false;
                try
                {
                    if (!t.IsCanceled && !t.IsFaulted)
                    {
                        using (HttpResponseMessage resp = t.Result)
                        {
                            if (resp.IsSuccessStatusCode)
                            {
                                string txt = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                                Dictionary<string, object> root = _json.DeserializeObject(txt) as Dictionary<string, object>;
                                if (root != null && GetBool(root, "ok", false))
                                {
                                    object statusObj;
                                    if (root.TryGetValue("status", out statusObj))
                                    {
                                        Dictionary<string, object> status = statusObj as Dictionary<string, object>;
                                        object trayObj;
                                        if (status != null && status.TryGetValue("tray", out trayObj))
                                        {
                                            tray = trayObj as Dictionary<string, object>;
                                            success = tray != null;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                catch { }
                finally
                {
                    cts.Dispose();
                }

                if (_quitting || _flyout == null) return;
                _flyout.Dispatcher.BeginInvoke(new Action(delegate
                {
                    _statusPollInFlight = false;
                    if (_quitting) return;
                    if (!success)
                    {
                        _failures++;
                        if (_failures >= 5) ExitTray();
                        return;
                    }
                    _failures = 0;
                    _lastTray = tray;
                    string tip = GetStr(tray, "tooltip");
                    if (tip.Length > 63) tip = tip.Substring(0, 63);
                    try { _notifyIcon.Text = tip; } catch { }
                    if (_flyout.IsVisible)
                    {
                        double prevH = _flyout.ActualHeight;
                        ApplyModel(tray);
                        if (Math.Abs(_flyout.ActualHeight - prevH) > 1.0) PositionFlyout();
                    }
                    else if (string.IsNullOrEmpty(_renderedStructureKey))
                    {
                        ApplyModel(tray);
                    }
                }));
            });
        }

        private void PostActionFireAndForget(string action, bool? enabled, int timeoutSec, Action<bool> onComplete)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["action"] = action;
            if (enabled.HasValue) payload["enabled"] = enabled.Value;
            if (action == "system-wake") payload["source"] = "windows-native-tray";

            string body = _json.Serialize(payload);
            StringContent content = new StringContent(body, Encoding.UTF8, "application/json");
            CancellationTokenSource cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSec));
            _http.PostAsync(_ipcUrl + "/v1/action", content, cts.Token).ContinueWith(delegate(Task<HttpResponseMessage> t)
            {
                bool ok = false;
                try
                {
                    if (!t.IsCanceled && !t.IsFaulted)
                    {
                        using (HttpResponseMessage resp = t.Result)
                        {
                            string txt = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                            if (resp.IsSuccessStatusCode && !string.IsNullOrEmpty(txt))
                            {
                                Dictionary<string, object> parsed = _json.DeserializeObject(txt) as Dictionary<string, object>;
                                ok = parsed != null && GetBool(parsed, "ok", false);
                            }
                        }
                    }
                }
                catch { }
                finally
                {
                    content.Dispose();
                    cts.Dispose();
                }

                if (onComplete != null && !_quitting && _flyout != null)
                {
                    _flyout.Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (!_quitting) onComplete(ok);
                    }));
                }
            });
        }

        private void ExitTray()
        {
            if (_quitting) return;
            _quitting = true;
            try { if (_pollTimer != null) _pollTimer.Stop(); } catch { }
            try { HideFlyout(); } catch { }
            try { if (_powerHandler != null) SystemEvents.PowerModeChanged -= _powerHandler; } catch { }
            try
            {
                if (_notifyIcon != null)
                {
                    _notifyIcon.Visible = false;
                    _notifyIcon.Dispose();
                }
            }
            catch { }
            try { if (_app != null) _app.Shutdown(); } catch { }
        }

        public void Dispose()
        {
            ExitTray();
            try { if (_http != null) _http.Dispose(); } catch { }
        }
    }
}
