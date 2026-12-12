using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Duytai 64-Bit Download Accelerator")]
[assembly: AssemblyDescription("Duytai 64-Bit Multi-Segment Download Engine (64/128 Threads)")]
[assembly: AssemblyConfiguration("Release x64")]
[assembly: AssemblyCompany("DOANDUY Software")]
[assembly: AssemblyProduct("Duytai 64-Bit")]
[assembly: AssemblyCopyright("Copyright © 2026 DOANDUY. All rights reserved.")]
[assembly: AssemblyTrademark("Duytai")]
[assembly: AssemblyVersion("7.9.7.0")]
[assembly: AssemblyFileVersion("7.9.7.0")]
[assembly: AssemblyInformationalVersion("7.9.7")]
[assembly: ComVisible(false)]

namespace HyperIDM
{
    internal static class Program
    {
        internal const int Port = 17890;
        internal static readonly string AppUrl = "http://127.0.0.1:17890";
        private const string MutexName = "Local\\HyperIDM_Ultra_SingleInstance_Mutex_v3";
        internal const string PipeName = "HyperIDM_Ultra_IPC_Pipe_v3";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        private static extern IntPtr GetThreadDesktop(uint dwThreadId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetThreadDesktop(IntPtr hDesktop);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr hObject);

        private static bool RespawnOnInteractiveDesktopIfNeeded(string[] args)
        {
            try
            {
                if (args != null)
                {
                    for (int i = 0; i < args.Length; i++)
                    {
                        if (string.Equals(args[i], "--on-default-desktop", StringComparison.OrdinalIgnoreCase))
                        {
                            return false;
                        }
                    }
                }

                IntPtr hDesk = GetThreadDesktop(GetCurrentThreadId());
                StringBuilder sb = new StringBuilder(256);
                int needed;
                if (hObjToName(hDesk, sb, out needed))
                {
                    string deskName = sb.ToString();
                    if (!string.IsNullOrEmpty(deskName) &&
                        !string.Equals(deskName, "Default", StringComparison.OrdinalIgnoreCase))
                    {
                        string exePath = Process.GetCurrentProcess().MainModule.FileName;
                        StringBuilder cmd = new StringBuilder();
                        cmd.Append('"').Append(exePath).Append("\" --on-default-desktop");
                        if (args != null)
                        {
                            for (int i = 0; i < args.Length; i++)
                            {
                                if (!string.IsNullOrEmpty(args[i]))
                                {
                                    cmd.Append(" \"").Append(args[i].Replace("\"", "\\\"")).Append('"');
                                }
                            }
                        }

                        STARTUPINFO si = new STARTUPINFO();
                        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                        si.lpDesktop = "winsta0\\default";
                        PROCESS_INFORMATION pi;
                        if (CreateProcessW(
                            null,
                            cmd,
                            IntPtr.Zero,
                            IntPtr.Zero,
                            false,
                            0,
                            IntPtr.Zero,
                            AppDomain.CurrentDomain.BaseDirectory,
                            ref si,
                            out pi))
                        {
                            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
                            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                            return true;
                        }

                        IntPtr hDef = OpenDesktop("Default", 0, false, 0x01FF);
                        if (hDef != IntPtr.Zero) SetThreadDesktop(hDef);
                    }
                }
            }
            catch { }
            return false;
        }

        private static bool hObjToName(IntPtr hObj, StringBuilder sb, out int needed)
        {
            needed = 0;
            if (hObj == IntPtr.Zero) return false;
            return GetUserObjectInformation(hObj, 2, sb, sb.Capacity * 2, out needed);
        }

        [STAThread]
        private static void Main(string[] args)
        {
            if (RespawnOnInteractiveDesktopIfNeeded(args)) return;
            try { SetProcessDPIAware(); } catch { }
            ServicePointManager.Expect100Continue = false;
            ServicePointManager.DefaultConnectionLimit = 32;

            bool startMinimized = false;
            string initialUrl = ExtractUrlArg(args, out startMinimized);

            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    SendToRunningInstance(!string.IsNullOrEmpty(initialUrl) ? ("URL|" + initialUrl) : (startMinimized ? "NOOP" : "SHOW_MAIN"));
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e)
                {
                    LogCrash("UIThreadException", e.Exception);
                };
                AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
                {
                    LogCrash("UnhandledException", e.ExceptionObject as Exception);
                };

                using (TrayAgentContext context = new TrayAgentContext(initialUrl, startMinimized))
                {
                    Application.Run(context);
                }
            }
        }

        private static void LogCrash(string kind, Exception ex)
        {
            if (ex == null) return;
            try
            {
                string logPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "duytai-crash.log");
                File.AppendAllText(logPath, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] [" + kind + "] " + ex.ToString() + Environment.NewLine);
            }
            catch { }
        }

        private static string ExtractUrlArg(string[] args, out bool startMinimized)
        {
            startMinimized = false;
            if (args == null) return null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = (args[i] ?? "").Trim();
                if (string.IsNullOrEmpty(a)) continue;

                if (string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "-tray", StringComparison.OrdinalIgnoreCase))
                {
                    startMinimized = true;
                    continue;
                }

                if (a.StartsWith("duytai://", StringComparison.OrdinalIgnoreCase) ||
                    a.StartsWith("hyperidm://", StringComparison.OrdinalIgnoreCase))
                {
                    int prefixLen = a.StartsWith("duytai://", StringComparison.OrdinalIgnoreCase) ? "duytai://".Length : "hyperidm://".Length;
                    string raw = a.Substring(prefixLen).TrimStart('/');
                    if (raw.StartsWith("download?", StringComparison.OrdinalIgnoreCase))
                    {
                        string query = raw.Substring("download?".Length);
                        Match m = Regex.Match(query, @"(?:^|&)url=([^&]+)", RegexOptions.IgnoreCase);
                        if (m.Success)
                        {
                            try
                            {
                                string decoded = Uri.UnescapeDataString(m.Groups[1].Value).Trim();
                                Uri parsed;
                                if (Uri.TryCreate(decoded, UriKind.Absolute, out parsed) &&
                                    (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps))
                                {
                                    return parsed.AbsoluteUri;
                                }
                            }
                            catch { }
                        }
                        continue;
                    }
                    if (raw.IndexOf("://", StringComparison.Ordinal) >= 0)
                    {
                        Uri parsedRaw;
                        if (Uri.TryCreate(raw, UriKind.Absolute, out parsedRaw) &&
                            (parsedRaw.Scheme == Uri.UriSchemeHttp || parsedRaw.Scheme == Uri.UriSchemeHttps))
                        {
                            return parsedRaw.AbsoluteUri;
                        }
                        continue;
                    }
                    if (!string.IsNullOrEmpty(raw))
                    {
                        Uri prefixed;
                        if (Uri.TryCreate("https://" + raw, UriKind.Absolute, out prefixed) &&
                            (prefixed.Scheme == Uri.UriSchemeHttp || prefixed.Scheme == Uri.UriSchemeHttps))
                        {
                            return prefixed.AbsoluteUri;
                        }
                    }
                    continue;
                }

                if (a.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                    a.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    return a;
                }
            }
            return null;
        }

        private static void SendToRunningInstance(string payload)
        {
            if (payload == "NOOP") return;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    using (NamedPipeClientStream client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out))
                    {
                        client.Connect(1200);
                        byte[] data = Encoding.UTF8.GetBytes(payload);
                        client.Write(data, 0, data.Length);
                        client.Flush();
                        return;
                    }
                }
                catch
                {
                    Thread.Sleep(250);
                }
            }
        }

        internal static bool IsServerRunning()
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult result = client.BeginConnect("127.0.0.1", Port, null, null);
                    WaitHandle wh = result.AsyncWaitHandle;
                    try
                    {
                        bool success = wh.WaitOne(TimeSpan.FromMilliseconds(800));
                        if (!success) return false;
                        client.EndConnect(result);
                        return true;
                    }
                    finally
                    {
                        try { wh.Close(); } catch { }
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void OpenWebBrowserFallback()
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = AppUrl,
                    UseShellExecute = true
                });
            }
            catch { }
        }
    }

    internal static class IdmFormat
    {
        private static readonly NumberFormatInfo CommaNum;

        static IdmFormat()
        {
            CommaNum = (NumberFormatInfo)CultureInfo.InvariantCulture.NumberFormat.Clone();
            CommaNum.NumberDecimalSeparator = ",";
            CommaNum.NumberGroupSeparator = ".";
        }

        public static string FormatBytes(long bytes)
        {
            if (bytes < 0) bytes = 0;
            if (bytes == 0) return "0 B";
            if (bytes < 1024L) return bytes.ToString() + " B";
            double kb = bytes / 1024.0;
            if (kb < 1024.0) return kb.ToString("0.00", CommaNum) + " KB";
            double mb = kb / 1024.0;
            if (mb < 1024.0) return mb.ToString("0.00", CommaNum) + " MB";
            double gb = mb / 1024.0;
            return gb.ToString("0.00", CommaNum) + " GB";
        }

        public static string FormatSpeed(long bps, bool useSecWord)
        {
            if (bps <= 0) return "";
            string unitSuffix = useSecWord ? "/sec" : "/s";
            if (bps < 1024L) return bps.ToString() + " B" + unitSuffix;
            double kb = bps / 1024.0;
            if (kb < 1024.0) return kb.ToString("0.00", CommaNum) + " KB" + unitSuffix;
            double mb = kb / 1024.0;
            if (mb < 1024.0) return mb.ToString("0.00", CommaNum) + " MB" + unitSuffix;
            double gb = mb / 1024.0;
            return gb.ToString("0.00", CommaNum) + " GB" + unitSuffix;
        }

        public static string FormatPercent(double pct)
        {
            if (pct < 0) pct = 0;
            if (pct > 100) pct = 100;
            return pct.ToString("0.00", CommaNum) + "%";
        }

        public static string FormatEta(int etaSec, bool hasEta, string status)
        {
            string st = (status ?? "").ToLowerInvariant();
            if (st == "completed") return "0 giây";
            if (st == "paused" || st == "error" || st == "canceled" || st == "queued") return "";
            if (!hasEta || etaSec < 0) return "";
            if (etaSec < 60) return etaSec.ToString() + " giây";
            int mins = etaSec / 60;
            int secs = etaSec % 60;
            if (mins < 60) return string.Format("{0} phút {1} giây", mins, secs);
            int hrs = mins / 60;
            mins = mins % 60;
            return string.Format("{0} giờ {1} phút", hrs, mins);
        }

        public static string TranslateStatus(string status, double progress, string error)
        {
            string st = (status ?? "").ToLowerInvariant();
            if (st == "completed") return "Hoàn thành";
            if (st == "downloading") return FormatPercent(progress);
            if (st == "probing") return "Đang dò kết nối...";
            if (st == "resolving") return "Đang phân giải...";
            if (st == "muxing") return "Đang ghép MP4...";
            if (st == "paused") return progress > 0 ? ("Tạm dừng (" + FormatPercent(progress) + ")") : "Tạm dừng";
            if (st == "queued") return "Đang chờ tải";
            if (st == "error") return string.IsNullOrEmpty(error) ? "Lỗi tải xuống" : ("Lỗi: " + error);
            if (st == "canceled") return "Đã hủy";
            return status ?? "";
        }

        public static bool IsActiveStatus(string status)
        {
            string st = (status ?? "").ToLowerInvariant();
            return st == "downloading" || st == "probing" || st == "resolving" || st == "muxing";
        }

        public static string SanitizeFileName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "";
            char[] invalid = Path.GetInvalidFileNameChars();
            StringBuilder sb = new StringBuilder(name.Length);
            for (int i = 0; i < name.Length; i++)
            {
                char c = name[i];
                if (Array.IndexOf(invalid, c) >= 0) sb.Append('_');
                else sb.Append(c);
            }
            return sb.ToString().Trim().TrimEnd('.', ' ');
        }

        private static readonly Regex GenericFileNameRe = new Regex(
            @"^(?:(?:download|downloading|download_file|uc|export|file|attachment|index|videoplayback)(?:\.(?:bin|php|html?|aspx?|jsp|cgi|tmp))?|latest|release|releases|stable|beta|nightly|canary|insiders?|current|installer|setup|update|updates|get|fetch|redirect|asset|artifact|raw|blob|default)$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex RealFileExtRe = new Regex(
            @"^\.(?:[a-z][a-z0-9]{0,7}|7z|3gp|3g2|r\d{2,3}|\d{3})$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        public static bool IsGenericFileName(string name)
        {
            if (string.IsNullOrEmpty(name)) return true;
            string b = Path.GetFileName(name.Trim().Replace('\\', '/'));
            if (string.IsNullOrEmpty(b) || b == "." || b == "/") return true;
            return GenericFileNameRe.IsMatch(b);
        }

        public static bool HasRealExtension(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            string ext = Path.GetExtension(name.Trim());
            return !string.IsNullOrEmpty(ext) && RealFileExtRe.IsMatch(ext);
        }

        public static string GuessFileName(string url)
        {
            if (string.IsNullOrEmpty(url)) return "";
            try
            {
                Match yt = Regex.Match(url, @"(?:youtube\.com/(?:watch\?v=|shorts/)|youtu\.be/)([A-Za-z0-9_-]{6,})", RegexOptions.IgnoreCase);
                if (yt.Success) return "YouTube_" + yt.Groups[1].Value + ".mp4";

                if (Regex.IsMatch(url, @"ipsw\.me/download/", RegexOptions.IgnoreCase))
                {
                    return "Apple_Firmware.ipsw";
                }

                Uri uri;
                if (Uri.TryCreate(url, UriKind.Absolute, out uri))
                {
                    Match qfn = Regex.Match(uri.Query, @"(?:^|[?&])(?:filename|file|name)=([^&]+)", RegexOptions.IgnoreCase);
                    if (qfn.Success)
                    {
                        string decoded = SanitizeFileName(Uri.UnescapeDataString(qfn.Groups[1].Value));
                        if (!string.IsNullOrEmpty(decoded)) return decoded;
                    }

                    string lastSeg = Path.GetFileName(Uri.UnescapeDataString(uri.AbsolutePath));
                    lastSeg = SanitizeFileName(lastSeg);
                    if (!string.IsNullOrEmpty(lastSeg) && lastSeg != "/") return lastSeg;
                }
            }
            catch { }
            return "download_file";
        }

        public static CategoryInfo DetectCategory(string url, string fileName)
        {
            string target = ((fileName ?? "") + " " + (url ?? "")).ToLowerInvariant();
            string fn = (fileName ?? "").ToLowerInvariant();

            string ext = "";
            try
            {
                if (Regex.IsMatch(fn, @"\.tar\.(gz|bz2|xz|zst|md5)$"))
                {
                    if (fn.EndsWith(".tar.md5")) return new CategoryInfo("Firmware / ISO", "Firmware_ISO", Color.FromArgb(14, 116, 144));
                    return new CategoryInfo("Dữ liệu nén", "Compressed", Color.FromArgb(180, 83, 9));
                }
                ext = Path.GetExtension(fn).TrimStart('.');
                if (string.IsNullOrEmpty(ext) && !string.IsNullOrEmpty(url))
                {
                    Uri uri;
                    if (Uri.TryCreate(url, UriKind.Absolute, out uri))
                    {
                        ext = Path.GetExtension(uri.AbsolutePath).TrimStart('.').ToLowerInvariant();
                    }
                }
            }
            catch { }

            if (Regex.IsMatch(target, @"ipsw\.me/|updates\.cdn-apple\.com/.*\.ipsw") ||
                ext == "ipsw" || ext == "iso" || ext == "img" || ext == "bin" || ext == "vhd" || ext == "vhdx" ||
                ext == "vmdk" || ext == "vdi" || ext == "qcow2" || ext == "wim" || ext == "esd" || ext == "swm" ||
                ext == "ova" || ext == "ovf" || ext == "hex" || ext == "uf2" || ext == "fw" || ext == "rom" ||
                ext == "ffu" || ext == "ota" || ext == "kdz" || ext == "pac")
            {
                return new CategoryInfo("Firmware / ISO", "Firmware_ISO", Color.FromArgb(14, 116, 144));
            }

            if (ext == "zip" || ext == "rar" || ext == "7z" || ext == "ace" || ext == "arj" || ext == "bz2" ||
                ext == "tbz2" || ext == "cab" || ext == "gz" || ext == "gzip" || ext == "tgz" || ext == "lzh" ||
                ext == "lha" || ext == "lz" || ext == "lzma" || ext == "tlz" || ext == "pak" || ext == "par2" ||
                ext == "sea" || ext == "sit" || ext == "sitx" || ext == "tar" || ext == "xz" || ext == "txz" ||
                ext == "z" || ext == "zst" || ext == "whl" || ext == "nupkg" || ext == "crx" || ext == "xpi" ||
                ext == "torrent" || Regex.IsMatch(ext, @"^r\d{2,3}$") || Regex.IsMatch(ext, @"^\d{3}$"))
            {
                return new CategoryInfo("Dữ liệu nén", "Compressed", Color.FromArgb(180, 83, 9));
            }

            if (ext == "exe" || ext == "msi" || ext == "msu" || ext == "msix" || ext == "msixbundle" ||
                ext == "appx" || ext == "apk" || ext == "apks" || ext == "xapk" || ext == "aab" || ext == "ipa" ||
                ext == "dmg" || ext == "pkg" || ext == "deb" || ext == "rpm" || ext == "appimage" || ext == "jar" ||
                ext == "war" || ext == "bat" || ext == "cmd" || ext == "ps1" || ext == "sh" || ext == "run")
            {
                return new CategoryInfo("Chương trình", "Programs", Color.FromArgb(37, 99, 235));
            }

            if (Regex.IsMatch(target, @"youtube\.com/(watch|shorts)|youtu\.be/") ||
                ext == "3gp" || ext == "3g2" || ext == "asf" || ext == "avi" || ext == "f4v" || ext == "flv" ||
                ext == "m2ts" || ext == "mts" || ext == "m4v" || ext == "mkv" || ext == "mov" || ext == "mp4" ||
                ext == "mpe" || ext == "mpeg" || ext == "mpg" || ext == "ogv" || ext == "qt" || ext == "rm" ||
                ext == "rmvb" || ext == "ts" || ext == "tsv" || ext == "vob" || ext == "webm" || ext == "wmv" ||
                ext == "m3u8" || ext == "mpd")
            {
                return new CategoryInfo("Video", "Video", Color.FromArgb(147, 51, 234));
            }

            if (ext == "aac" || ext == "aif" || ext == "aiff" || ext == "alac" || ext == "amr" || ext == "ape" ||
                ext == "flac" || ext == "m4a" || ext == "m4b" || ext == "m4p" || ext == "m4r" || ext == "mid" ||
                ext == "midi" || ext == "mp2" || ext == "mp3" || ext == "mpa" || ext == "oga" || ext == "ogg" ||
                ext == "opus" || ext == "plj" || ext == "ra" || ext == "ram" || ext == "wav" || ext == "wma")
            {
                return new CategoryInfo("Âm nhạc", "Music", Color.FromArgb(219, 39, 119));
            }

            if (ext == "pdf" || ext == "doc" || ext == "docx" || ext == "xls" || ext == "xlsx" || ext == "ppt" ||
                ext == "pptx" || ext == "pps" || ext == "ppsx" || ext == "odt" || ext == "ods" || ext == "odp" ||
                ext == "epub" || ext == "mobi" || ext == "azw3" || ext == "txt" || ext == "rtf" || ext == "csv" ||
                ext == "chm" || ext == "djvu" || ext == "xps" || ext == "tif" || ext == "tiff" || ext == "psd" ||
                ext == "ai" || ext == "svg" || ext == "jpg" || ext == "jpeg" || ext == "png" || ext == "webp" ||
                ext == "gif" || ext == "json" || ext == "xml" || ext == "sql" || ext == "db" || ext == "sqlite")
            {
                return new CategoryInfo("Tài liệu", "Documents", Color.FromArgb(5, 150, 105));
            }

            return new CategoryInfo("Tệp tin khác", "General", Color.FromArgb(71, 85, 105));
        }
    }

    internal sealed class InterceptItem
    {
        public string Url;
        public string FileName;
        public string Referrer;
        public string Source;
        public string VideoQuality;
        public Dictionary<string, string> Headers;
    }

    internal sealed class CategoryInfo
    {
        public string DisplayName;
        public string FolderName;
        public Color BadgeColor;

        public CategoryInfo(string displayName, string folderName, Color badgeColor)
        {
            DisplayName = displayName;
            FolderName = folderName;
            BadgeColor = badgeColor;
        }
    }

    internal sealed class SegmentSnapshot
    {
        public int Id;
        public long Start;
        public long Current;
        public long End;
        public string Status;
        public long SpeedBps;
        public string Ip;
        public int Progress;
    }

    internal sealed class JobSnapshot
    {
        public string Id;
        public string Url;
        public string FinalUrl;
        public string ResolverType;
        public string FileName;
        public string FilePath;
        public string SaveDir;
        public string Status;
        public string Error;
        public long TotalBytes;
        public long DownloadedBytes;
        public double Progress;
        public int MaxConnections;
        public bool AcceptRanges;
        public string ExpectedSha1;
        public long CurrentSpeedBps;
        public long PeakSpeedBps;
        public int EtaSeconds;
        public bool HasEta;
        public long ElapsedMs;
        public string CategoryFolder;
        public string ChecksumStatus;
        public string ChecksumAlgo;
        public string ChecksumActual;
        public string LastTryTime;
        public List<SegmentSnapshot> Segments = new List<SegmentSnapshot>();
    }

    internal sealed class JobsSnapshotResponse
    {
        public long Revision = -1;
        public string DefaultSaveDir;
        public long GlobalLimitBps;
        public List<JobSnapshot> Jobs = new List<JobSnapshot>();
    }

    internal sealed class TrayAgentContext : ApplicationContext
    {
        private readonly Control uiHost;
        private readonly NotifyIcon trayIcon;
        private readonly ContextMenuStrip trayMenu;
        private readonly ToolStripMenuItem menuClipboard;
        private readonly ToolStripMenuItem menuBrowser;
        private readonly System.Windows.Forms.Timer monitorTimer;
        private readonly System.Windows.Forms.Timer watchdogTimer;

        private readonly IntPtr iconHandle;
        private readonly Icon appIcon;

        private readonly Dictionary<string, DateTime> recentPromptedUrls = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> activeDialogUrls = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, IdmProgressForm> progressForms = new Dictionary<string, IdmProgressForm>(StringComparer.Ordinal);
        private readonly Dictionary<string, string> idmKnownKeys = new Dictionary<string, string>(StringComparer.Ordinal);
        private readonly Queue<MethodInvoker> uiQueue = new Queue<MethodInvoker>();

        internal void RunOnUiThread(MethodInvoker action)
        {
            if (action == null || isExiting) return;
            lock (uiQueue)
            {
                uiQueue.Enqueue(action);
            }
        }

        private MainIdmForm mainForm;
        private FloatingDropBoxForm dropBoxForm;
        private SiteGrabberForm siteGrabberForm;

        private bool clipboardEnabled = true;
        private bool browserInterceptEnabled = true;
        private bool autoShowProgress = true;
        private int defaultThreads = 128;
        private string lastClipboardText = "";
        private int pollingQueueFlag = 0;
        private int watchdogBusyFlag = 0;
        private volatile bool isExiting = false;
        private bool shownTrayHint = false;

        private Process serverProcess = null;
        private IntPtr engineJobHandle = IntPtr.Zero;
        private DateTime lastServerStartAttempt = DateTime.MinValue;
        private readonly object engineLock = new object();
        private Thread pipeThread;
        private int monitorTickCounter = 0;
        private bool hasIdmRegKey = true;

        private static readonly object authTokenLock = new object();
        private static string cachedAuthToken = "";
        private static DateTime cachedAuthTokenCheckedUtc = DateTime.MinValue;
        private static DateTime cachedAuthTokenMtimeUtc = DateTime.MinValue;

        private static readonly HashSet<string> DangerousFileExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".exe", ".msi", ".msu", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe",
            ".js", ".jse", ".wsf", ".wsh", ".hta", ".scr", ".pif", ".com", ".reg",
            ".cpl", ".msc", ".jar", ".lnk", ".url", ".scf", ".library-ms", ".searchconnector-ms", ".appref-ms"
        };

        internal static bool IsDangerousFile(string filePath)
        {
            if (string.IsNullOrEmpty(filePath)) return false;
            try
            {
                string trimmed = filePath.Trim().TrimEnd('.', ' ');
                int adsIdx = trimmed.IndexOf(':', 2);
                if (adsIdx > 0) return true;
                string ext = Path.GetExtension(trimmed);
                return !string.IsNullOrEmpty(ext) && DangerousFileExts.Contains(ext);
            }
            catch { return false; }
        }

        internal void RememberClipboardText(string text)
        {
            lastClipboardText = text ?? "";
            try { lastClipboardSeq = GetClipboardSequenceNumber(); } catch { }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll")]
        private static extern uint GetClipboardSequenceNumber();

        private uint lastClipboardSeq = 0;

        internal const string DefaultIdmFileTypes =
            "3GP 7Z AAC ACE AIF AIFF APK APKS XAPK ARJ ASF AVI BIN BZ2 CAB CRX CSV DEB DMG DOC DOCX EPUB ESD EXE F4V FLAC FLV GZ GZIP HEX IMG IPA IPSW ISO JAR JPG JPEG JSON LHA LZH LZMA M2TS M3U8 M4A M4V MKV MOBI MOV MP3 MP4 MPA MPD MPE MPEG MPG MSI MSIX MSU NUPKG OGG OGV OPUS OTA OVA OVF PDF PKG PLJ PNG PPS PPT PPTX PSD QCOW2 QT R0* R1* RA RAM RAR RM RMVB ROM RPM RTF SEA SIT SITX SQL SQLITE SVG TAR TBZ2 TGZ TIF TIFF TORRENT TS TXT UF2 VHD VHDX VMDK VOB WAV WEBM WEBP WHL WIM WMA WMV XLS XLSX XML XZ Z ZIP ZST";

        private string customFileTypes = DefaultIdmFileTypes;
        private bool catchAllFileFormats = true;

        private static readonly Regex DownloadExtRegex = new Regex(
            @"\.(3gp|3g2|7z|aac|ace|aif|aiff|alac|apk|apks|xapk|aab|ipa|arj|asf|avi|bin|bz2|tbz2|cab|crx|xpi|csv|dat|db|sqlite|deb|dmg|doc|docx|dwg|dxf|epub|mobi|azw3|esd|wim|swm|exe|f4v|ffu|flac|flv|fw|gz|gzip|tgz|hex|uf2|img|ipsw|iso|jar|war|jpg|jpeg|png|gif|webp|svg|avif|ico|bmp|json|xml|yaml|yml|lzh|lha|lz|lzma|tlz|m2ts|mts|m3u8|mpd|m4a|m4b|m4p|m4r|m4v|mkv|mov|mp2|mp3|mp4|mpa|mpe|mpeg|mpg|msi|msix|msixbundle|appx|msu|nupkg|whl|odt|ods|odp|oga|ogg|ogv|opus|ota|ova|ovf|pak|par2|pdf|pkg|plj|pps|ppsx|ppt|pptx|psd|ai|qcow2|qt|r\d{2,3}|\d{3}|ra|ram|rar|rm|rmvb|rom|rpm|appimage|rtf|s7z|sea|sit|sitx|sql|srt|ass|vtt|stl|tar|tif|tiff|torrent|ts|tsv|txt|vhd|vhdx|vmdk|vdi|vob|wav|webm|wma|wmv|xls|xlsx|xps|xz|txz|z|zip|zst)(?:$|[?#&])",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex SpecialHostRegex = new Regex(
            @"^https?://(?:(?:www\.)?(?:ipsw\.me/download/|youtube\.com/(?:watch\?v=|shorts/)|youtu\.be/)|updates\.cdn-apple\.com/|appldnld\.apple\.com/|github\.com/.+/releases/download/|objects\.githubusercontent\.com/|huggingface\.co/.+/resolve/|drive\.usercontent\.google\.com/download|drive\.google\.com/uc\?|onedrive\.live\.com/download|dl\.dropboxusercontent\.com/|download\.microsoft\.com/)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern bool DestroyIcon(IntPtr handle);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool EnableWindow(IntPtr hWnd, bool bEnable);

        [StructLayout(LayoutKind.Sequential)]
        internal struct SYSTEM_POWER_STATUS
        {
            public byte ACLineStatus;
            public byte BatteryFlag;
            public byte BatteryLifePercent;
            public byte SystemStatusFlag;
            public int BatteryLifeTime;
            public int BatteryFullLifeTime;
        }

        [DllImport("kernel32.dll")]
        internal static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

        public TrayAgentContext(string initialUrl, bool startMinimized)
        {
            uiHost = new Control();
            IntPtr forceHandle = uiHost.Handle;
            if (forceHandle == IntPtr.Zero) { }

            try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            if (appIcon == null) appIcon = CreateIdmGlobeIcon(out iconHandle);

            trayMenu = new ContextMenuStrip();
            trayMenu.ShowImageMargin = false;
            trayMenu.Font = new Font("Segoe UI", 9.25f, FontStyle.Regular);

            ToolStripMenuItem menuOpen = new ToolStripMenuItem("Mở Duytai (Cửa sổ chính)");
            menuOpen.Font = new Font(trayMenu.Font, FontStyle.Bold);
            menuOpen.Click += delegate { ShowMainForm(); };

            ToolStripMenuItem menuAddUrl = new ToolStripMenuItem("Thêm URL tải xuống mới...");
            menuAddUrl.Click += delegate { ShowDownloadDialog("", null, null, null, "Thêm URL thủ công"); };

            ToolStripMenuItem menuGrabber = new ToolStripMenuItem("Duytai Site Grabber (Quét toàn bộ tệp trên trang web)...");
            menuGrabber.Click += delegate { ShowSiteGrabberDialog(""); };

            ToolStripMenuItem menuDropBox = new ToolStripMenuItem("Hiện/Ẩn Giỏ thả link nổi (Floating Drop Target)");
            menuDropBox.Click += delegate { ToggleFloatingDropBox(); };

            menuClipboard = new ToolStripMenuItem("Tự động bắt link khi Copy (Clipboard) [Bật]");
            menuClipboard.Checked = true;
            menuClipboard.Click += delegate { SetClipboardEnabled(!clipboardEnabled); };

            menuBrowser = new ToolStripMenuItem("Tự động bắt link từ Trình duyệt [Bật]");
            menuBrowser.Checked = true;
            menuBrowser.Click += delegate { SetBrowserInterceptEnabled(!browserInterceptEnabled); };

            ToolStripMenuItem menuPauseAll = new ToolStripMenuItem("Dừng tất cả tác vụ đang tải");
            menuPauseAll.Click += delegate { PauseAllActiveJobsAsync(); };

            ToolStripMenuItem menuOpenFolder = new ToolStripMenuItem("Mở thư mục Tải xuống (Downloads\\Duytai)");
            menuOpenFolder.Click += delegate { OpenDownloadsFolder(); };

            ToolStripMenuItem menuUpdate = new ToolStripMenuItem("Kiểm tra cập nhật (GitHub)...");
            menuUpdate.Click += delegate { CheckForUpdatesAsync(mainForm); };

            ToolStripMenuItem menuExit = new ToolStripMenuItem("Thoát hoàn toàn Duytai");
            menuExit.Click += delegate { ExitApplication(); };

            trayMenu.Items.Add(menuOpen);
            trayMenu.Items.Add(menuAddUrl);
            trayMenu.Items.Add(menuGrabber);
            trayMenu.Items.Add(menuDropBox);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add(menuClipboard);
            trayMenu.Items.Add(menuBrowser);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add(menuPauseAll);
            trayMenu.Items.Add(menuOpenFolder);
            trayMenu.Items.Add(menuUpdate);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add(menuExit);

            trayIcon = new NotifyIcon();
            trayIcon.Icon = appIcon;
            trayIcon.Text = "Duytai — Trình Tăng Tốc Tải Xuống 64-Bit";
            trayIcon.ContextMenuStrip = trayMenu;
            trayIcon.Visible = true;
            trayIcon.DoubleClick += delegate { ShowMainForm(); };

            try
            {
                lastClipboardSeq = GetClipboardSequenceNumber();
                if (Clipboard.ContainsText())
                {
                    lastClipboardText = Clipboard.GetText() ?? "";
                }
            }
            catch { }

            InitIdmRegistrySnapshot();
            LoadUserSettings();
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!isExiting && !Program.IsServerRunning()) StartEngineDaemon();
                }
                catch { }
            });
            StartPipeListener();

            monitorTimer = new System.Windows.Forms.Timer();
            monitorTimer.Interval = 400;
            monitorTimer.Tick += MonitorTimer_Tick;
            monitorTimer.Start();

            watchdogTimer = new System.Windows.Forms.Timer();
            watchdogTimer.Interval = 5000;
            watchdogTimer.Tick += WatchdogTimer_Tick;
            watchdogTimer.Start();

            mainForm = new MainIdmForm(this);
            mainForm.ShowInTaskbar = true;

            if (!string.IsNullOrEmpty(initialUrl))
            {
                if (!startMinimized)
                {
                    ShowMainForm();
                }
                ShowDownloadDialog(initialUrl, null, null, null, "Liên kết khởi chạy");
            }
            else if (!startMinimized)
            {
                ShowMainForm();
            }
        }

        private static string GetSettingsFilePath()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Duytai");
            try { Directory.CreateDirectory(dir); } catch { }
            return Path.Combine(dir, "settings.json");
        }

        internal void LoadUserSettings()
        {
            try
            {
                string path = GetSettingsFilePath();
                if (!File.Exists(path)) return;
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> d = js.DeserializeObject(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                if (d == null) return;
                int thr = (int)GetDictLong(d, "defaultThreads", defaultThreads);
                defaultThreads = (thr == 64) ? 64 : 128;
                autoShowProgress = GetDictBool(d, "autoShowProgress", autoShowProgress);
                catchAllFileFormats = GetDictBool(d, "catchAllFileFormats", catchAllFileFormats);
                string cft = GetDictString(d, "customFileTypes");
                if (!string.IsNullOrEmpty(cft)) customFileTypes = cft;
                SetClipboardEnabled(GetDictBool(d, "clipboardEnabled", clipboardEnabled));
                SetBrowserInterceptEnabled(GetDictBool(d, "browserInterceptEnabled", browserInterceptEnabled));
            }
            catch { }
        }

        internal void SaveUserSettings()
        {
            try
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["defaultThreads"] = defaultThreads;
                d["clipboardEnabled"] = clipboardEnabled;
                d["browserInterceptEnabled"] = browserInterceptEnabled;
                d["autoShowProgress"] = autoShowProgress;
                d["catchAllFileFormats"] = catchAllFileFormats;
                d["customFileTypes"] = customFileTypes;
                JavaScriptSerializer js = new JavaScriptSerializer();
                File.WriteAllText(GetSettingsFilePath(), js.Serialize(d), Encoding.UTF8);
            }
            catch { }
        }

        internal Icon SharedIcon { get { return appIcon; } }
        internal bool IsExiting { get { return isExiting; } }
        internal bool ClipboardEnabled { get { return clipboardEnabled; } }
        internal bool BrowserInterceptEnabled { get { return browserInterceptEnabled; } }
        internal bool AutoShowProgress { get { return autoShowProgress; } set { autoShowProgress = value; SaveUserSettings(); } }
        internal int DefaultThreads { get { return defaultThreads; } set { defaultThreads = (value == 128) ? 128 : 64; SaveUserSettings(); } }
        internal string CustomFileTypes { get { return customFileTypes; } set { customFileTypes = string.IsNullOrEmpty(value) ? DefaultIdmFileTypes : value; SaveUserSettings(); } }
        internal bool CatchAllFileFormats { get { return catchAllFileFormats; } set { catchAllFileFormats = value; SaveUserSettings(); } }

        internal void SetClipboardEnabled(bool value)
        {
            clipboardEnabled = value;
            menuClipboard.Checked = value;
            menuClipboard.Text = value
                ? "Tự động bắt link khi Copy (Clipboard) [Bật]"
                : "Tự động bắt link khi Copy (Clipboard) [Tắt]";
            if (mainForm != null && !mainForm.IsDisposed) mainForm.UpdateCaptureStatusLabel();
            SaveUserSettings();
        }

        internal void SetBrowserInterceptEnabled(bool value)
        {
            browserInterceptEnabled = value;
            menuBrowser.Checked = value;
            menuBrowser.Text = value
                ? "Tự động bắt link từ Trình duyệt [Bật]"
                : "Tự động bắt link từ Trình duyệt [Tắt]";
            if (mainForm != null && !mainForm.IsDisposed) mainForm.UpdateCaptureStatusLabel();
            SaveUserSettings();
        }

        internal void ShowMainForm()
        {
            if (isExiting) return;
            if (mainForm == null || mainForm.IsDisposed)
            {
                mainForm = new MainIdmForm(this);
            }
            mainForm.Show();
            mainForm.WindowState = FormWindowState.Normal;
            try
            {
                ShowWindow(mainForm.Handle, 1);
                SetForegroundWindow(mainForm.Handle);
            }
            catch { }
            mainForm.Activate();
            mainForm.BringToFront();
            mainForm.TriggerImmediateRefresh();
        }

        internal void ShowSiteGrabberDialog(string initialUrl)
        {
            if (isExiting) return;
            if (siteGrabberForm == null || siteGrabberForm.IsDisposed)
            {
                siteGrabberForm = new SiteGrabberForm(this, initialUrl);
            }
            siteGrabberForm.Show();
            siteGrabberForm.WindowState = FormWindowState.Normal;
            siteGrabberForm.Activate();
            siteGrabberForm.BringToFront();
        }

        internal void ToggleFloatingDropBox()
        {
            if (isExiting) return;
            if (dropBoxForm != null && !dropBoxForm.IsDisposed && dropBoxForm.Visible)
            {
                dropBoxForm.Hide();
                return;
            }
            if (dropBoxForm == null || dropBoxForm.IsDisposed)
            {
                dropBoxForm = new FloatingDropBoxForm(this);
            }
            dropBoxForm.Show();
            dropBoxForm.BringToFront();
        }

        internal void UpdateFloatingDropBox(long totalSpeedBps, int activeCount)
        {
            if (dropBoxForm != null && !dropBoxForm.IsDisposed && dropBoxForm.Visible)
            {
                dropBoxForm.UpdateTelemetry(totalSpeedBps, activeCount);
            }
        }

        internal void NotifyHiddenToTray()
        {
            if (shownTrayHint || isExiting) return;
            shownTrayHint = true;
            try
            {
                trayIcon.ShowBalloonTip(
                    2200,
                    "Duytai 64-Bit vẫn đang chạy",
                    "Ứng dụng đang chạy ngầm ở khay hệ thống để tự động bắt mọi link tải.",
                    ToolTipIcon.Info);
            }
            catch { }
        }

        internal void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            if (isExiting) return;
            try { trayIcon.ShowBalloonTip(2500, title, text, icon); } catch { }
        }

        internal void OpenProgressForm(string jobId, string initialFileName, string initialUrl, int threads)
        {
            if (isExiting || string.IsNullOrEmpty(jobId)) return;
            IdmProgressForm existing;
            if (progressForms.TryGetValue(jobId, out existing) && existing != null && !existing.IsDisposed)
            {
                if (!existing.Visible) existing.Show();
                if (existing.WindowState == FormWindowState.Minimized) existing.WindowState = FormWindowState.Normal;
                existing.Activate();
                existing.BringToFront();
                return;
            }

            IdmProgressForm pf = new IdmProgressForm(this, jobId, initialFileName, initialUrl, threads);
            progressForms[jobId] = pf;
            pf.FormClosed += delegate
            {
                progressForms.Remove(jobId);
            };
            pf.Show();
            pf.Activate();
        }

        internal void RefreshMainFormNow()
        {
            if (mainForm != null && !mainForm.IsDisposed && mainForm.Visible)
            {
                mainForm.TriggerImmediateRefresh();
            }
        }

        private static Icon CreateIdmGlobeIcon(out IntPtr hIcon)
        {
            using (Bitmap bmp = new Bitmap(32, 32, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(Color.Transparent);

                // Classic IDM green/teal 3D globe
                RectangleF globeRect = new RectangleF(2f, 2f, 28f, 28f);
                using (GraphicsPath path = new GraphicsPath())
                {
                    path.AddEllipse(globeRect);
                    using (PathGradientBrush pgb = new PathGradientBrush(path))
                    {
                        pgb.CenterPoint = new PointF(11f, 10f);
                        pgb.CenterColor = Color.FromArgb(255, 110, 231, 183);
                        pgb.SurroundColors = new Color[] { Color.FromArgb(255, 5, 120, 95) };
                        g.FillEllipse(pgb, globeRect);
                    }
                    g.SetClip(path);

                    // Latitude & longitude meridian arcs
                    using (Pen gridPen = new Pen(Color.FromArgb(170, 236, 253, 245), 1.25f))
                    {
                        g.DrawEllipse(gridPen, new RectangleF(9f, 2f, 14f, 28f));
                        g.DrawLine(gridPen, 16f, 2f, 16f, 30f);
                        g.DrawLine(gridPen, 2f, 16f, 30f, 16f);
                        g.DrawArc(gridPen, new RectangleF(2f, 5f, 28f, 10f), 15, 150);
                        g.DrawArc(gridPen, new RectangleF(2f, 17f, 28f, 10f), 195, 150);
                    }
                    g.ResetClip();
                }

                using (Pen rimPen = new Pen(Color.FromArgb(255, 6, 95, 70), 1.5f))
                {
                    g.DrawEllipse(rimPen, globeRect);
                }

                // Crisp gold/orange download lightning accent at bottom-right
                PointF[] arrow = new PointF[]
                {
                    new PointF(19f, 11f),
                    new PointF(25f, 11f),
                    new PointF(25f, 20f),
                    new PointF(29f, 20f),
                    new PointF(22f, 29f),
                    new PointF(15f, 20f),
                    new PointF(19f, 20f)
                };
                using (Pen arrowBorder = new Pen(Color.FromArgb(240, 124, 45, 18), 1.4f))
                {
                    arrowBorder.LineJoin = LineJoin.Round;
                    g.DrawPolygon(arrowBorder, arrow);
                }
                using (LinearGradientBrush arrowBrush = new LinearGradientBrush(
                    new Rectangle(15, 11, 14, 18),
                    Color.FromArgb(255, 254, 240, 138),
                    Color.FromArgb(255, 245, 158, 11),
                    LinearGradientMode.Vertical))
                {
                    g.FillPolygon(arrowBrush, arrow);
                }

                hIcon = bmp.GetHicon();
                return Icon.FromHandle(hIcon);
            }
        }

        private void StartPipeListener()
        {
            pipeThread = new Thread(delegate()
            {
                PipeSecurity pipeSec = null;
                try
                {
                    pipeSec = new PipeSecurity();
                    SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
                    if (currentUser != null)
                    {
                        pipeSec.AddAccessRule(new PipeAccessRule(currentUser, PipeAccessRights.FullControl, AccessControlType.Allow));
                    }
                    pipeSec.AddAccessRule(new PipeAccessRule(
                        new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                        PipeAccessRights.FullControl,
                        AccessControlType.Deny));
                }
                catch { pipeSec = null; }

                while (!isExiting)
                {
                    try
                    {
                        using (NamedPipeServerStream server = pipeSec != null
                            ? new NamedPipeServerStream(
                                Program.PipeName,
                                PipeDirection.In,
                                4,
                                PipeTransmissionMode.Byte,
                                PipeOptions.None,
                                4096,
                                4096,
                                pipeSec)
                            : new NamedPipeServerStream(
                                Program.PipeName,
                                PipeDirection.In,
                                4,
                                PipeTransmissionMode.Byte,
                                PipeOptions.None))
                        {
                            server.WaitForConnection();
                            if (isExiting) break;

                            using (MemoryStream ms = new MemoryStream())
                            {
                                byte[] buf = new byte[4096];
                                int read;
                                int total = 0;
                                const int MaxPipeBytes = 16384;
                                while (total < MaxPipeBytes && (read = server.Read(buf, 0, Math.Min(buf.Length, MaxPipeBytes - total))) > 0)
                                {
                                    ms.Write(buf, 0, read);
                                    total += read;
                                }
                                string msg = Encoding.UTF8.GetString(ms.ToArray()).Trim();
                                if (!string.IsNullOrEmpty(msg) && !isExiting)
                                {
                                    HandlePipeCommand(msg);
                                }
                            }
                        }
                    }
                    catch
                    {
                        if (isExiting) break;
                        Thread.Sleep(250);
                    }
                }
            });
            pipeThread.IsBackground = true;
            pipeThread.Start();
        }

        private void HandlePipeCommand(string msg)
        {
            try
            {
                RunOnUiThread(new MethodInvoker(delegate
                {
                    if (isExiting) return;
                    if (msg == "SHOW_MAIN")
                    {
                        ShowMainForm();
                    }
                    else if (msg.StartsWith("URL|", StringComparison.Ordinal))
                    {
                        string url = msg.Substring(4).Trim();
                        Uri parsed;
                        if (!string.IsNullOrEmpty(url) &&
                            Uri.TryCreate(url, UriKind.Absolute, out parsed) &&
                            (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps))
                        {
                            ShowDownloadDialog(parsed.AbsoluteUri, null, null, null, "Liên kết bên ngoài");
                        }
                    }
                }));
            }
            catch { }
        }

        private void MonitorTimer_Tick(object sender, EventArgs e)
        {
            if (isExiting) return;

            while (true)
            {
                MethodInvoker act = null;
                lock (uiQueue)
                {
                    if (uiQueue.Count > 0) act = uiQueue.Dequeue();
                }
                if (act == null) break;
                try { act(); } catch { }
            }

            if (clipboardEnabled)
            {
                CheckClipboard();
            }

            monitorTickCounter++;
            if (browserInterceptEnabled && (monitorTickCounter % 3 == 0))
            {
                bool checkReg = hasIdmRegKey ? (monitorTickCounter % 12 == 0) : (monitorTickCounter % 150 == 0);
                PollBrowserInterceptQueueAsync(checkReg);
            }
        }

        private void InitIdmRegistrySnapshot()
        {
            try
            {
                using (RegistryKey dmKey = Registry.CurrentUser.OpenSubKey(@"Software\DownloadManager", false))
                {
                    if (dmKey == null)
                    {
                        hasIdmRegKey = false;
                        return;
                    }
                    hasIdmRegKey = true;
                    string[] names = dmKey.GetSubKeyNames();
                    for (int i = 0; i < names.Length; i++)
                    {
                        int numId;
                        if (!int.TryParse(names[i], out numId)) continue;
                        try
                        {
                            using (RegistryKey sub = dmKey.OpenSubKey(names[i], false))
                            {
                                if (sub == null) continue;
                                object stObj = sub.GetValue("st_time");
                                string stTime = stObj != null ? Convert.ToString(stObj, CultureInfo.InvariantCulture) : "";
                                idmKnownKeys[names[i]] = stTime;
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
        }

        private void CheckIdmRegistryIntercept()
        {
            try
            {
                using (RegistryKey dmKey = Registry.CurrentUser.OpenSubKey(@"Software\DownloadManager", false))
                {
                    if (dmKey == null)
                    {
                        hasIdmRegKey = false;
                        return;
                    }
                    hasIdmRegKey = true;
                    string[] names = dmKey.GetSubKeyNames();
                    for (int i = 0; i < names.Length; i++)
                    {
                        int numId;
                        if (!int.TryParse(names[i], out numId)) continue;
                        try
                        {
                            using (RegistryKey sub = dmKey.OpenSubKey(names[i], false))
                            {
                                if (sub == null) continue;
                                object stObj = sub.GetValue("st_time");
                                string stTime = stObj != null ? Convert.ToString(stObj, CultureInfo.InvariantCulture) : "";

                                string prevSt;
                                if (idmKnownKeys.TryGetValue(names[i], out prevSt) && string.Equals(prevSt, stTime, StringComparison.Ordinal))
                                {
                                    continue;
                                }
                                idmKnownKeys[names[i]] = stTime;

                                string url0 = (sub.GetValue("Url0") as string ?? "").Trim();
                                if (!url0.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                                    !url0.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                                {
                                    continue;
                                }

                                string decodedName = "";
                                string frFncd = sub.GetValue("FR_FNCD") as string;
                                if (!string.IsNullOrEmpty(frFncd))
                                {
                                    try
                                    {
                                        decodedName = IdmFormat.SanitizeFileName(Uri.UnescapeDataString(frFncd.Replace("+", " ")));
                                    }
                                    catch { decodedName = IdmFormat.SanitizeFileName(frFncd); }
                                }
                                if (string.IsNullOrEmpty(decodedName))
                                {
                                    string rawFn = sub.GetValue("FileName") as string;
                                    if (!string.IsNullOrEmpty(rawFn))
                                    {
                                        int qIdx = rawFn.IndexOf('?');
                                        if (qIdx > 0) rawFn = rawFn.Substring(0, qIdx);
                                        decodedName = IdmFormat.SanitizeFileName(rawFn);
                                    }
                                }

                                string cookie = sub.GetValue("Cookie") as string;
                                string referer = sub.GetValue("Referer") as string;
                                string ua = sub.GetValue("UA") as string;

                                Dictionary<string, string> hdrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                                if (!string.IsNullOrEmpty(cookie)) hdrs["Cookie"] = cookie;
                                if (!string.IsNullOrEmpty(referer)) hdrs["Referer"] = referer;
                                if (!string.IsNullOrEmpty(ua)) hdrs["User-Agent"] = ua;

                                string finalUrl = url0;
                                string finalName = decodedName;
                                string finalRef = referer;
                                Dictionary<string, string> finalHdrs = hdrs.Count > 0 ? hdrs : null;
                                RunOnUiThread(new MethodInvoker(delegate
                                {
                                    if (isExiting || !CanPromptUrl(finalUrl)) return;
                                    ShowDownloadDialog(
                                        finalUrl,
                                        string.IsNullOrEmpty(finalName) ? null : finalName,
                                        finalRef,
                                        finalHdrs,
                                        "Bắt tự động từ Chrome/Edge");
                                }));
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
        }

        private void WatchdogTimer_Tick(object sender, EventArgs e)
        {
            if (isExiting) return;
            if (Interlocked.CompareExchange(ref watchdogBusyFlag, 1, 0) != 0) return;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!isExiting && !Program.IsServerRunning())
                    {
                        if ((DateTime.UtcNow - lastServerStartAttempt).TotalSeconds >= 6)
                        {
                            StartEngineDaemon();
                        }
                    }
                }
                finally
                {
                    Interlocked.Exchange(ref watchdogBusyFlag, 0);
                }
            });
        }

        internal void EnsureServerRunningSync(int maxWaitMs)
        {
            if (Program.IsServerRunning()) return;
            StartEngineDaemon();
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < maxWaitMs)
            {
                if (Program.IsServerRunning()) return;
                Thread.Sleep(150);
            }
        }

        private void StartEngineDaemon()
        {
            lock (engineLock)
            {
                try
                {
                    if (serverProcess != null && !serverProcess.HasExited &&
                        (DateTime.UtcNow - lastServerStartAttempt).TotalSeconds < 5.0)
                    {
                        return;
                    }
                }
                catch { }
                lastServerStartAttempt = DateTime.UtcNow;
                try
                {
                    string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                    string serverJs = Path.Combine(baseDir, "server.js");
                    if (!File.Exists(serverJs))
                    {
                        string fallbackDir = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                            @"Programs\Duytai");
                        string fallbackServer = Path.Combine(fallbackDir, "server.js");
                        if (!File.Exists(fallbackServer))
                        {
                            fallbackDir = Path.Combine(
                                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                @"Programs\HyperIDM");
                            fallbackServer = Path.Combine(fallbackDir, "server.js");
                        }
                        if (File.Exists(fallbackServer))
                        {
                            baseDir = fallbackDir;
                            serverJs = fallbackServer;
                        }
                    }
                    if (!File.Exists(serverJs)) return;

                    string nodePath = @"C:\Program Files\nodejs\node.exe";
                    if (!File.Exists(nodePath))
                    {
                        string nodeX86 = @"C:\Program Files (x86)\nodejs\node.exe";
                        nodePath = File.Exists(nodeX86) ? nodeX86 : "node.exe";
                    }

                    if (serverProcess != null)
                    {
                        try { serverProcess.Dispose(); } catch { }
                        serverProcess = null;
                    }

                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = nodePath,
                        Arguments = "--max-old-space-size=384 \"" + serverJs + "\"",
                        WorkingDirectory = baseDir,
                        CreateNoWindow = true,
                        UseShellExecute = false,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    serverProcess = Process.Start(psi);
                    AttachProcessToKillJob(serverProcess);
                    InvalidateAuthTokenCache();
                }
                catch (Exception ex)
                {
                    try
                    {
                        string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Duytai");
                        Directory.CreateDirectory(logDir);
                        File.AppendAllText(Path.Combine(logDir, "desktop-error.log"), DateTime.Now.ToString("s") + " [StartEngineDaemon] " + ex.Message + Environment.NewLine);
                    }
                    catch { }
                }
            }
        }

        private void AttachProcessToKillJob(Process proc)
        {
            if (proc == null) return;
            lock (engineLock)
            {
                try
                {
                    if (engineJobHandle == IntPtr.Zero)
                    {
                        engineJobHandle = CreateJobObject(IntPtr.Zero, null);
                        if (engineJobHandle != IntPtr.Zero)
                        {
                            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                            SetInformationJobObject(engineJobHandle, 9, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
                        }
                    }
                    if (engineJobHandle != IntPtr.Zero)
                    {
                        if (!AssignProcessToJobObject(engineJobHandle, proc.Handle))
                        {
                            int winErr = Marshal.GetLastWin32Error();
                            string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Duytai");
                            try
                            {
                                Directory.CreateDirectory(logDir);
                                File.AppendAllText(Path.Combine(logDir, "desktop-error.log"), DateTime.Now.ToString("s") + " [AttachProcessToKillJob] Win32Error=" + winErr + Environment.NewLine);
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }
        }

        private void CheckClipboard()
        {
            try
            {
                uint seq = GetClipboardSequenceNumber();
                if (seq != 0 && seq == lastClipboardSeq) return;
                lastClipboardSeq = seq;

                if (!Clipboard.ContainsText()) return;
                string text = Clipboard.GetText();
                if (string.IsNullOrEmpty(text)) return;

                if (string.Equals(text, lastClipboardText, StringComparison.Ordinal)) return;
                lastClipboardText = text;

                string candidate = text.Trim();
                if (IsDownloadableUrl(candidate, customFileTypes, catchAllFileFormats) && CanPromptUrl(candidate))
                {
                    ShowDownloadDialog(candidate, null, null, null, "Bắt tự động từ Clipboard");
                }
            }
            catch { }
        }

        internal static bool IsDownloadableUrl(string text)
        {
            return IsDownloadableUrl(text, DefaultIdmFileTypes, true);
        }

        internal static bool IsDownloadableUrl(string text, string customTypes, bool catchAll)
        {
            if (string.IsNullOrEmpty(text) || text.Length > 2048) return false;
            if (text.IndexOf('\n') >= 0 || text.IndexOf('\r') >= 0 || text.IndexOf(' ') >= 0) return false;

            Uri uri;
            if (!Uri.TryCreate(text, UriKind.Absolute, out uri)) return false;
            if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;
            if (uri.IsLoopback && uri.Port == Program.Port) return false;

            if (SpecialHostRegex.IsMatch(text)) return true;
            if (Regex.IsMatch(uri.Query, @"(?:^|[?&])(?:download|dl|attachment|export=download|file|filename)=", RegexOptions.IgnoreCase)) return true;

            if (catchAll && (DownloadExtRegex.IsMatch(uri.AbsolutePath) || DownloadExtRegex.IsMatch(text))) return true;

            string ext = (Path.GetExtension(uri.AbsolutePath) ?? "").TrimStart('.').ToUpperInvariant();
            if (!string.IsNullOrEmpty(ext) && !string.IsNullOrEmpty(customTypes))
            {
                string[] tokens = customTypes.Split(new char[] { ' ', ',', ';', '\r', '\n', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < tokens.Length; i++)
                {
                    string tok = tokens[i].Trim().TrimStart('.').ToUpperInvariant();
                    if (string.Equals(tok, ext, StringComparison.OrdinalIgnoreCase)) return true;
                    if (tok.EndsWith("*", StringComparison.Ordinal) && ext.StartsWith(tok.Substring(0, tok.Length - 1), StringComparison.OrdinalIgnoreCase)) return true;
                }
            }

            return false;
        }

        private bool CanPromptUrl(string url)
        {
            if (activeDialogUrls.Contains(url)) return false;

            DateTime now = DateTime.UtcNow;
            if (recentPromptedUrls.Count > 64)
            {
                List<string> stale = new List<string>();
                foreach (KeyValuePair<string, DateTime> kv in recentPromptedUrls)
                {
                    if ((now - kv.Value).TotalSeconds >= 60.0) stale.Add(kv.Key);
                }
                for (int i = 0; i < stale.Count; i++) recentPromptedUrls.Remove(stale[i]);
            }

            DateTime lastShown;
            if (recentPromptedUrls.TryGetValue(url, out lastShown))
            {
                if ((now - lastShown).TotalSeconds < 6.0) return false;
            }
            return true;
        }

        private void PollBrowserInterceptQueueAsync(bool checkRegistry)
        {
            if (Interlocked.CompareExchange(ref pollingQueueFlag, 1, 0) != 0) return;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (checkRegistry) CheckIdmRegistryIntercept();

                    string json = HttpRequest("GET", Program.AppUrl + "/api/intercept-queue", null, 800);
                    if (string.IsNullOrEmpty(json)) return;

                    List<InterceptItem> items = ParseInterceptQueue(json);
                    if (items.Count == 0) return;

                    RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (isExiting) return;
                        for (int i = 0; i < items.Count; i++)
                        {
                            InterceptItem item = items[i];
                            if (!string.IsNullOrEmpty(item.Url) && CanPromptUrl(item.Url))
                            {
                                ShowDownloadDialog(item.Url, item.FileName, item.Referrer, item.Headers, string.IsNullOrEmpty(item.Source) ? "Bắt link từ Trình duyệt" : item.Source, item.VideoQuality);
                            }
                        }
                    }));
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref pollingQueueFlag, 0);
                }
            });
        }

        private static List<InterceptItem> ParseInterceptQueue(string json)
        {
            List<InterceptItem> list = new List<InterceptItem>();
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                object parsed = js.DeserializeObject(json);
                object[] rawItems = parsed as object[];

                if (rawItems == null)
                {
                    Dictionary<string, object> dict = parsed as Dictionary<string, object>;
                    if (dict != null)
                    {
                        object arrObj;
                        if (dict.TryGetValue("items", out arrObj) || dict.TryGetValue("queue", out arrObj))
                        {
                            rawItems = arrObj as object[];
                        }
                    }
                }

                if (rawItems == null) return list;

                for (int i = 0; i < rawItems.Length; i++)
                {
                    Dictionary<string, object> obj = rawItems[i] as Dictionary<string, object>;
                    if (obj == null) continue;

                    string url = GetDictString(obj, "url");
                    if (string.IsNullOrEmpty(url)) continue;

                    InterceptItem item = new InterceptItem();
                    item.Url = url;
                    item.FileName = GetDictString(obj, "fileName");
                    item.Referrer = GetDictString(obj, "referrer");
                    item.Source = GetDictString(obj, "source");
                    item.VideoQuality = GetDictString(obj, "videoQuality");

                    object headersObj;
                    if (obj.TryGetValue("headers", out headersObj))
                    {
                        Dictionary<string, object> hDict = headersObj as Dictionary<string, object>;
                        if (hDict != null)
                        {
                            item.Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                            foreach (KeyValuePair<string, object> kv in hDict)
                            {
                                if (kv.Value != null) item.Headers[kv.Key] = kv.Value.ToString();
                            }
                        }
                    }
                    list.Add(item);
                }
            }
            catch { }
            return list;
        }

        internal static string GetDictString(Dictionary<string, object> dict, string key)
        {
            if (dict == null) return null;
            object val;
            if (dict.TryGetValue(key, out val) && val != null) return val.ToString();
            return null;
        }

        internal static long GetDictLong(Dictionary<string, object> dict, string key, long fallback)
        {
            if (dict == null) return fallback;
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                try { return Convert.ToInt64(val, CultureInfo.InvariantCulture); } catch { }
            }
            return fallback;
        }

        internal static double GetDictDouble(Dictionary<string, object> dict, string key, double fallback)
        {
            if (dict == null) return fallback;
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                try { return Convert.ToDouble(val, CultureInfo.InvariantCulture); } catch { }
            }
            return fallback;
        }

        internal static bool GetDictBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            if (dict == null) return fallback;
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                try { return Convert.ToBoolean(val, CultureInfo.InvariantCulture); } catch { }
            }
            return fallback;
        }

        internal static JobsSnapshotResponse FetchJobsSnapshot(int timeoutMs)
        {
            string json = HttpRequest("GET", Program.AppUrl + "/api/jobs", null, timeoutMs);
            JavaScriptSerializer js = new JavaScriptSerializer();
            js.MaxJsonLength = 32 * 1024 * 1024;
            Dictionary<string, object> root = js.DeserializeObject(json) as Dictionary<string, object>;
            JobsSnapshotResponse resp = new JobsSnapshotResponse();
            if (root == null) return resp;

            resp.Revision = GetDictLong(root, "revision", -1);
            resp.DefaultSaveDir = GetDictString(root, "defaultSaveDir") ?? GetBaseDownloadDir();
            resp.GlobalLimitBps = GetDictLong(root, "globalLimitBps", 0);

            object jobsObj;
            if (root.TryGetValue("jobs", out jobsObj))
            {
                object[] arr = jobsObj as object[];
                if (arr != null)
                {
                    for (int i = 0; i < arr.Length; i++)
                    {
                        Dictionary<string, object> jd = arr[i] as Dictionary<string, object>;
                        if (jd == null) continue;
                        resp.Jobs.Add(ParseJobSnapshot(jd));
                    }
                }
            }
            return resp;
        }

        internal static JobSnapshot ParseJobSnapshot(Dictionary<string, object> jd)
        {
            JobSnapshot job = new JobSnapshot();
            job.Id = GetDictString(jd, "id") ?? "";
            job.Url = GetDictString(jd, "url") ?? "";
            job.FinalUrl = GetDictString(jd, "finalUrl") ?? job.Url;
            job.ResolverType = GetDictString(jd, "resolverType") ?? "direct";
            job.FileName = GetDictString(jd, "fileName") ?? "download.bin";
            job.FilePath = GetDictString(jd, "filePath") ?? "";
            job.SaveDir = GetDictString(jd, "saveDir") ?? "";
            job.Status = GetDictString(jd, "status") ?? "queued";
            job.Error = GetDictString(jd, "error") ?? "";
            job.TotalBytes = GetDictLong(jd, "totalBytes", 0);
            job.DownloadedBytes = GetDictLong(jd, "downloadedBytes", 0);
            job.Progress = GetDictDouble(jd, "progress", 0);
            job.MaxConnections = (int)GetDictLong(jd, "maxConnections", 64);
            job.AcceptRanges = GetDictBool(jd, "acceptRanges", false);
            job.ExpectedSha1 = GetDictString(jd, "expectedSha1") ?? "";
            job.CurrentSpeedBps = GetDictLong(jd, "currentSpeedBps", 0);
            job.PeakSpeedBps = GetDictLong(jd, "peakSpeedBps", 0);
            job.ElapsedMs = GetDictLong(jd, "elapsedMs", 0);
            job.LastTryTime = GetDictString(jd, "lastTryTime") ?? "";

            object etaObj;
            if (jd.TryGetValue("etaSeconds", out etaObj) && etaObj != null)
            {
                try
                {
                    job.EtaSeconds = Convert.ToInt32(etaObj, CultureInfo.InvariantCulture);
                    job.HasEta = true;
                }
                catch { job.HasEta = false; }
            }

            object idmObj;
            if (jd.TryGetValue("idm", out idmObj))
            {
                Dictionary<string, object> idm = idmObj as Dictionary<string, object>;
                if (idm != null)
                {
                    object catObj;
                    if (idm.TryGetValue("category", out catObj))
                    {
                        Dictionary<string, object> catDict = catObj as Dictionary<string, object>;
                        if (catDict != null)
                        {
                            job.CategoryFolder = GetDictString(catDict, "category") ?? GetDictString(catDict, "folder");
                        }
                        else if (catObj != null)
                        {
                            job.CategoryFolder = catObj.ToString();
                        }
                    }

                    object csObj;
                    if (idm.TryGetValue("checksum", out csObj))
                    {
                        Dictionary<string, object> cs = csObj as Dictionary<string, object>;
                        if (cs != null)
                        {
                            job.ChecksumStatus = GetDictString(cs, "status") ?? "";
                            job.ChecksumAlgo = GetDictString(cs, "algo") ?? GetDictString(cs, "algorithm") ?? "";
                            job.ChecksumActual = GetDictString(cs, "actual") ?? "";
                        }
                    }
                }
            }

            if (string.IsNullOrEmpty(job.CategoryFolder))
            {
                job.CategoryFolder = IdmFormat.DetectCategory(job.Url, job.FileName).FolderName;
            }

            object segsObj;
            if (jd.TryGetValue("segments", out segsObj))
            {
                object[] segArr = segsObj as object[];
                if (segArr != null)
                {
                    for (int i = 0; i < segArr.Length; i++)
                    {
                        Dictionary<string, object> sd = segArr[i] as Dictionary<string, object>;
                        if (sd == null) continue;
                        SegmentSnapshot seg = new SegmentSnapshot();
                        seg.Id = (int)GetDictLong(sd, "id", i);
                        seg.Start = GetDictLong(sd, "start", 0);
                        seg.Current = GetDictLong(sd, "current", 0);
                        seg.End = GetDictLong(sd, "end", -1);
                        seg.Status = GetDictString(sd, "status") ?? "pending";
                        seg.SpeedBps = GetDictLong(sd, "speedBps", 0);
                        seg.Ip = GetDictString(sd, "ip") ?? "";
                        seg.Progress = (int)GetDictLong(sd, "progress", 0);
                        job.Segments.Add(seg);
                    }
                }
            }

            return job;
        }

        internal void ShowDownloadDialog(string url, string suggestedFileName, string referrer, Dictionary<string, string> headers, string sourceLabel)
        {
            ShowDownloadDialog(url, suggestedFileName, referrer, headers, sourceLabel, null);
        }

        internal void ShowDownloadDialog(string url, string suggestedFileName, string referrer, Dictionary<string, string> headers, string sourceLabel, string preferredQuality)
        {
            string normalized = (url ?? "").Trim();
            if (!string.IsNullOrEmpty(normalized))
            {
                if (activeDialogUrls.Contains(normalized)) return;
                activeDialogUrls.Add(normalized);
                recentPromptedUrls[normalized] = DateTime.UtcNow;
            }

            DownloadFileInfoForm form = new DownloadFileInfoForm(this, normalized, suggestedFileName, referrer, headers, sourceLabel, preferredQuality);
            form.FormClosed += delegate
            {
                if (!string.IsNullOrEmpty(normalized))
                {
                    activeDialogUrls.Remove(normalized);
                    recentPromptedUrls[normalized] = DateTime.UtcNow;
                }
            };
            form.Show();
            form.Activate();
        }

        internal void StartQuickDownload(string url, string fileName, int threads, string sourceLabel)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    EnsureServerRunningSync(4000);
                    CategoryInfo cat = IdmFormat.DetectCategory(url, fileName);
                    string saveDir = Path.Combine(GetBaseDownloadDir(), cat.FolderName);
                    Directory.CreateDirectory(saveDir);

                    Dictionary<string, object> payload = new Dictionary<string, object>();
                    payload["url"] = url;
                    if (!string.IsNullOrEmpty(fileName)) payload["fileName"] = fileName;
                    payload["saveDir"] = saveDir;
                    payload["autoCategory"] = false;
                    payload["maxConnections"] = threads > 0 ? threads : defaultThreads;

                    JavaScriptSerializer js = new JavaScriptSerializer();
                    string respJson = HttpRequest("POST", Program.AppUrl + "/api/jobs", js.Serialize(payload), 6000);
                    Dictionary<string, object> resp = js.DeserializeObject(respJson) as Dictionary<string, object>;
                    string jobId = GetDictString(resp, "id");
                    string respName = GetDictString(resp, "fileName") ?? fileName ?? IdmFormat.GuessFileName(url);

                    RunOnUiThread(new MethodInvoker(delegate
                    {
                        RefreshMainFormNow();
                        if (!string.IsNullOrEmpty(jobId) && autoShowProgress)
                        {
                            OpenProgressForm(jobId, respName, url, threads > 0 ? threads : defaultThreads);
                        }
                    }));
                }
                catch (Exception ex)
                {
                    RunOnUiThread(new MethodInvoker(delegate
                    {
                        ShowBalloon("Duytai — Lỗi khởi tạo", ex.Message, ToolTipIcon.Error);
                    }));
                }
            });
        }

        internal void PauseAllActiveJobsAsync()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                int pausedCount = 0;
                try
                {
                    string json = HttpRequest("POST", Program.AppUrl + "/api/pause-all", "{}", 3000);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                    pausedCount = (int)GetDictLong(d, "pausedCount", 0);
                }
                catch { }

                RunOnUiThread(new MethodInvoker(delegate
                {
                    if (isExiting) return;
                    RefreshMainFormNow();
                    ShowBalloon(
                        "Duytai",
                        pausedCount > 0 ? string.Format("Đã tạm dừng {0} tác vụ đang tải.", pausedCount) : "Không có tác vụ nào đang tải.",
                        ToolTipIcon.Info);
                }));
            });
        }

        internal static void OpenDownloadsFolder()
        {
            try
            {
                string dir = GetBaseDownloadDir();
                Directory.CreateDirectory(dir);
                Process.Start(new ProcessStartInfo
                {
                    FileName = "explorer.exe",
                    Arguments = "\"" + dir + "\"",
                    UseShellExecute = true
                });
            }
            catch { }
        }

        internal static void OpenFolderSelectFile(string filePath, string fallbackDir)
        {
            try
            {
                if (!string.IsNullOrEmpty(filePath) && File.Exists(filePath))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = "explorer.exe",
                        Arguments = "/select,\"" + filePath + "\"",
                        UseShellExecute = true
                    });
                    return;
                }
                string dir = !string.IsNullOrEmpty(fallbackDir) && Directory.Exists(fallbackDir)
                    ? fallbackDir
                    : GetBaseDownloadDir();
                Directory.CreateDirectory(dir);
                Process.Start(new ProcessStartInfo
                {
                    FileName = "explorer.exe",
                    Arguments = "\"" + dir + "\"",
                    UseShellExecute = true
                });
            }
            catch { }
        }

        internal static string GetBaseDownloadDir()
        {
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.Combine(Path.Combine(profile, "Downloads"), "Duytai");
        }

        internal static void InvalidateAuthTokenCache()
        {
            lock (authTokenLock)
            {
                cachedAuthToken = "";
                cachedAuthTokenCheckedUtc = DateTime.MinValue;
                cachedAuthTokenMtimeUtc = DateTime.MinValue;
            }
        }

        internal static string GetAuthToken()
        {
            lock (authTokenLock)
            {
                DateTime now = DateTime.UtcNow;
                if (!string.IsNullOrEmpty(cachedAuthToken) && (now - cachedAuthTokenCheckedUtc).TotalSeconds < 5.0)
                {
                    return cachedAuthToken;
                }
                try
                {
                    string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Duytai");
                    string tokenFile = Path.Combine(dataDir, "auth.token");
                    if (File.Exists(tokenFile))
                    {
                        DateTime mtime = File.GetLastWriteTimeUtc(tokenFile);
                        if (!string.IsNullOrEmpty(cachedAuthToken) && mtime == cachedAuthTokenMtimeUtc)
                        {
                            cachedAuthTokenCheckedUtc = now;
                            return cachedAuthToken;
                        }
                        string tok = File.ReadAllText(tokenFile, Encoding.UTF8).Trim();
                        if (!string.IsNullOrEmpty(tok))
                        {
                            cachedAuthToken = tok;
                            cachedAuthTokenMtimeUtc = mtime;
                            cachedAuthTokenCheckedUtc = now;
                            return tok;
                        }
                    }
                    string fallbackFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "auth.token");
                    if (File.Exists(fallbackFile))
                    {
                        string tok = File.ReadAllText(fallbackFile, Encoding.UTF8).Trim();
                        if (!string.IsNullOrEmpty(tok))
                        {
                            cachedAuthToken = tok;
                            cachedAuthTokenCheckedUtc = now;
                            return tok;
                        }
                    }
                }
                catch { }
                return cachedAuthToken ?? "";
            }
        }

        internal static bool FetchHealthRevision(int timeoutMs, out long revision, out int activeJobs, out long totalSpeedBps, out long globalLimitBps)
        {
            revision = -1;
            activeJobs = 0;
            totalSpeedBps = 0;
            globalLimitBps = 0;
            try
            {
                string json = HttpRequest("GET", Program.AppUrl + "/api/health", null, timeoutMs);
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                if (d == null) return false;
                revision = GetDictLong(d, "revision", -1);
                activeJobs = (int)GetDictLong(d, "activeJobs", 0);
                totalSpeedBps = GetDictLong(d, "totalSpeedBps", 0);
                globalLimitBps = GetDictLong(d, "globalLimitBps", 0);
                return true;
            }
            catch
            {
                return false;
            }
        }

        internal static JobSnapshot FetchSingleJob(string jobId, int timeoutMs)
        {
            if (string.IsNullOrEmpty(jobId)) return null;
            string json = HttpRequest("GET", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(jobId), null, timeoutMs);
            JavaScriptSerializer js = new JavaScriptSerializer();
            js.MaxJsonLength = 8 * 1024 * 1024;
            Dictionary<string, object> root = js.DeserializeObject(json) as Dictionary<string, object>;
            if (root == null) return null;
            object jobObj;
            if (root.TryGetValue("job", out jobObj))
            {
                Dictionary<string, object> jd = jobObj as Dictionary<string, object>;
                if (jd != null) return ParseJobSnapshot(jd);
            }
            return null;
        }

        internal static string HttpRequest(string method, string url, string jsonBody, int timeoutMs)
        {
            return HttpRequestInternal(method, url, jsonBody, timeoutMs, true);
        }

        private static string HttpRequestInternal(string method, string url, string jsonBody, int timeoutMs, bool allowAuthRetry)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.ContentType = "application/json; charset=utf-8";
            string tok = GetAuthToken();
            if (!string.IsNullOrEmpty(tok))
            {
                req.Headers["X-Duytai-Token"] = tok;
            }

            if (jsonBody != null)
            {
                byte[] bytes = Encoding.UTF8.GetBytes(jsonBody);
                req.ContentLength = bytes.Length;
                using (Stream s = req.GetRequestStream())
                {
                    s.Write(bytes, 0, bytes.Length);
                }
            }

            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (Stream rs = resp.GetResponseStream())
                using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                {
                    return sr.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (allowAuthRetry && errResp != null && errResp.StatusCode == HttpStatusCode.Unauthorized)
                {
                    try { errResp.Close(); } catch { }
                    InvalidateAuthTokenCache();
                    return HttpRequestInternal(method, url, jsonBody, timeoutMs, false);
                }
                throw;
            }
        }

        internal void CheckForUpdatesAsync(IWin32Window owner)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    try { ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; } catch { }
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://api.github.com/repos/Doanduy09/HyperIDM-Ultra/releases/latest");
                    req.Method = "GET";
                    req.Timeout = 8000;
                    req.ReadWriteTimeout = 8000;
                    req.UserAgent = "Duytai-64Bit-Updater";
                    req.Accept = "application/vnd.github+json";

                    string body;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (Stream rs = resp.GetResponseStream())
                    using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                    {
                        body = sr.ReadToEnd();
                    }

                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> d = js.DeserializeObject(body) as Dictionary<string, object>;
                    string tag = (GetDictString(d, "tag_name") ?? "").Trim().TrimStart('v', 'V');
                    string htmlUrl = GetDictString(d, "html_url") ?? "https://github.com/Doanduy09/HyperIDM-Ultra/releases/latest";
                    string currentRaw = (Application.ProductVersion ?? "7.7.0").Split('+', '-')[0];

                    Version latestVer, currentVer;
                    bool hasUpdate = Version.TryParse(tag, out latestVer) && Version.TryParse(currentRaw, out currentVer) && latestVer > currentVer;

                    RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (isExiting) return;
                        if (hasUpdate)
                        {
                            DialogResult dr = MessageBox.Show(
                                owner,
                                string.Format("Đã có phiên bản Duytai mới: v{0} (hiện tại: v{1}).\n\nBạn có muốn mở trang GitHub Releases để tải bản cập nhật không?", tag, currentRaw),
                                "Cập nhật Duytai 64-Bit",
                                MessageBoxButtons.YesNo,
                                MessageBoxIcon.Information);
                            if (dr == DialogResult.Yes && (htmlUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || htmlUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase)))
                            {
                                try { Process.Start(new ProcessStartInfo { FileName = htmlUrl, UseShellExecute = true }); } catch { }
                            }
                        }
                        else
                        {
                            MessageBox.Show(
                                owner,
                                string.Format("Duytai 64-Bit của bạn đang ở phiên bản mới nhất (v{0}).", currentRaw),
                                "Kiểm tra cập nhật — Duytai",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Information);
                        }
                    }));
                }
                catch (Exception ex)
                {
                    RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (isExiting) return;
                        MessageBox.Show(
                            owner,
                            "Không thể kiểm tra cập nhật lúc này: " + ex.Message,
                            "Kiểm tra cập nhật — Duytai",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning);
                    }));
                }
            });
        }

        internal static string ExtractHttpError(Exception ex)
        {
            WebException wex = ex as WebException;
            if (wex != null && wex.Response != null)
            {
                try
                {
                    using (Stream rs = wex.Response.GetResponseStream())
                    using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                    {
                        string raw = sr.ReadToEnd();
                        Match m = Regex.Match(raw, "\"error\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
                        if (m.Success)
                        {
                            return Regex.Unescape(m.Groups[1].Value);
                        }
                        if (!string.IsNullOrEmpty(raw)) return raw;
                    }
                }
                catch { }
            }
            return ex != null ? ex.Message : "Lỗi không xác định";
        }

        internal void ExitApplication()
        {
            isExiting = true;
            try { monitorTimer.Stop(); monitorTimer.Dispose(); } catch { }
            try { watchdogTimer.Stop(); watchdogTimer.Dispose(); } catch { }

            try
            {
                List<IdmProgressForm> copy = new List<IdmProgressForm>(progressForms.Values);
                for (int i = 0; i < copy.Count; i++)
                {
                    try { copy[i].Close(); } catch { }
                }
                if (dropBoxForm != null && !dropBoxForm.IsDisposed)
                {
                    try { dropBoxForm.Close(); dropBoxForm.Dispose(); } catch { }
                }
                if (siteGrabberForm != null && !siteGrabberForm.IsDisposed)
                {
                    try { siteGrabberForm.Close(); siteGrabberForm.Dispose(); } catch { }
                }
                if (mainForm != null && !mainForm.IsDisposed)
                {
                    mainForm.Close();
                }
            }
            catch { }

            try
            {
                trayIcon.Visible = false;
                trayIcon.Dispose();
            }
            catch { }
            try { trayMenu.Dispose(); } catch { }

            try
            {
                using (NamedPipeClientStream wake = new NamedPipeClientStream(".", Program.PipeName, PipeDirection.Out))
                {
                    wake.Connect(100);
                }
            }
            catch { }

            try
            {
                HttpRequest("POST", Program.AppUrl + "/api/shutdown", "{}", 1500);
            }
            catch { }

            try
            {
                if (serverProcess != null)
                {
                    if (!serverProcess.HasExited && !serverProcess.WaitForExit(800))
                    {
                        serverProcess.Kill();
                    }
                    serverProcess.Dispose();
                    serverProcess = null;
                }
            }
            catch { }

            ExitThread();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (appIcon != null) appIcon.Dispose(); } catch { }
                if (iconHandle != IntPtr.Zero)
                {
                    try { DestroyIcon(iconHandle); } catch { }
                }
                if (engineJobHandle != IntPtr.Zero)
                {
                    try { CloseHandle(engineJobHandle); engineJobHandle = IntPtr.Zero; } catch { }
                }
                try { if (uiHost != null) uiHost.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class IdmWhiteColorTable : ProfessionalColorTable
    {
        public override Color MenuStripGradientBegin { get { return Color.White; } }
        public override Color MenuStripGradientEnd { get { return Color.White; } }
        public override Color MenuItemSelected { get { return Color.FromArgb(229, 243, 255); } }
        public override Color MenuItemSelectedGradientBegin { get { return Color.FromArgb(229, 243, 255); } }
        public override Color MenuItemSelectedGradientEnd { get { return Color.FromArgb(229, 243, 255); } }
        public override Color MenuItemBorder { get { return Color.FromArgb(153, 209, 255); } }
        public override Color MenuItemPressedGradientBegin { get { return Color.FromArgb(204, 232, 255); } }
        public override Color MenuItemPressedGradientEnd { get { return Color.FromArgb(204, 232, 255); } }
        public override Color ToolStripDropDownBackground { get { return Color.White; } }
        public override Color ImageMarginGradientBegin { get { return Color.FromArgb(248, 249, 251); } }
        public override Color ImageMarginGradientMiddle { get { return Color.FromArgb(248, 249, 251); } }
        public override Color ImageMarginGradientEnd { get { return Color.FromArgb(248, 249, 251); } }
    }

    internal sealed class DoubleBufferedDataGridView : DataGridView
    {
        private readonly System.Windows.Forms.Timer rangeScrollTimer;
        private readonly HashSet<DataGridViewRow> initialSelection = new HashSet<DataGridViewRow>();
        private int anchorRow = -1;
        private int rangeEnd = -1;
        private Point mouseDownPoint;
        private bool additiveRange;
        private bool completingRange;

        internal bool IsSelectingRange { get; private set; }
        internal event Action<bool> RangeSelectionCompleted;

        public DoubleBufferedDataGridView()
        {
            DoubleBuffered = true;
            rangeScrollTimer = new System.Windows.Forms.Timer { Interval = 75 };
            rangeScrollTimer.Tick += ScrollSelectionOnTick;
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left && e.Clicks == 1 && (ModifierKeys & Keys.Shift) == 0)
            {
                HitTestInfo hit = HitTest(e.X, e.Y);
                int right = ClientSize.Width - (VerticalScrollBar.Visible ? VerticalScrollBar.Width : 0);
                int bottom = ClientSize.Height - (HorizontalScrollBar.Visible ? HorizontalScrollBar.Height : 0);
                bool startsBelowRows = hit.Type == DataGridViewHitTestType.None && e.X >= 0 && e.X < right &&
                    e.Y >= ColumnHeadersHeight && e.Y < bottom && IsBelowLastRow(e.Y);
                if ((hit.RowIndex >= 0 && hit.ColumnIndex > 0) || startsBelowRows)
                {
                    // Rows.Count is a sentinel for the space after the final row.
                    anchorRow = startsBelowRows ? Rows.Count : hit.RowIndex;
                    mouseDownPoint = e.Location;
                    additiveRange = (ModifierKeys & Keys.Control) != 0;
                    initialSelection.Clear();
                    if (additiveRange)
                        foreach (DataGridViewRow row in SelectedRows) initialSelection.Add(row);
                }
            }
            base.OnMouseDown(e);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (anchorRow < 0 || (e.Button & MouseButtons.Left) == 0)
            {
                base.OnMouseMove(e);
                return;
            }

            if (!IsSelectingRange)
            {
                Size threshold = SystemInformation.DragSize;
                if (Math.Abs(e.X - mouseDownPoint.X) < Math.Max(1, threshold.Width / 2) &&
                    Math.Abs(e.Y - mouseDownPoint.Y) < Math.Max(1, threshold.Height / 2))
                {
                    base.OnMouseMove(e);
                    return;
                }
                IsSelectingRange = true;
                Capture = true;
                rangeScrollTimer.Start();
            }
            SelectRangeAt(e.Location, false);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left || !IsSelectingRange)
            {
                if (e.Button == MouseButtons.Left) ResetRange();
                base.OnMouseUp(e);
                return;
            }

            completingRange = true;
            try
            {
                base.OnMouseUp(e);
                SelectRangeAt(e.Location, true);
            }
            finally
            {
                completingRange = false;
                CompleteRange();
            }
        }

        protected override void OnCellClick(DataGridViewCellEventArgs e)
        {
            if (!IsSelectingRange) base.OnCellClick(e);
        }

        protected override void OnCellDoubleClick(DataGridViewCellEventArgs e)
        {
            if (!IsSelectingRange) base.OnCellDoubleClick(e);
        }

        protected override void OnMouseCaptureChanged(EventArgs e)
        {
            base.OnMouseCaptureChanged(e);
            if (!Disposing && !IsDisposed && !Capture && !completingRange)
            {
                if (IsSelectingRange) CompleteRange();
                else ResetRange();
            }
        }

        private void ScrollSelectionOnTick(object sender, EventArgs e)
        {
            if (!IsSelectingRange || (MouseButtons & MouseButtons.Left) == 0)
            {
                CompleteRange();
                return;
            }

            Point point = PointToClient(MousePosition);
            int first = FirstDisplayedScrollingRowIndex;
            if (first < 0) return;
            int bottom = ClientSize.Height - (HorizontalScrollBar.Visible ? HorizontalScrollBar.Height : 0);
            if (point.Y < ColumnHeadersHeight + 12 && first > 0)
                FirstDisplayedScrollingRowIndex = first - 1;
            else if (point.Y >= bottom - 12 && first + DisplayedRowCount(false) < Rows.Count)
                FirstDisplayedScrollingRowIndex = first + 1;
            SelectRangeAt(point, false);
        }

        private bool IsBelowLastRow(int y)
        {
            int lastRow = Rows.Count - 1;
            return lastRow >= 0 && Rows[lastRow].Displayed && y >= GetRowDisplayRectangle(lastRow, true).Bottom;
        }

        private void SelectRangeAt(Point point, bool force)
        {
            if (anchorRow < 0 || anchorRow > Rows.Count) return;
            int first = FirstDisplayedScrollingRowIndex;
            if (first < 0) return;
            int last = Math.Min(Rows.Count - 1, first + Math.Max(1, DisplayedRowCount(true)) - 1);
            int right = ClientSize.Width - (VerticalScrollBar.Visible ? VerticalScrollBar.Width : 0);
            int x = Math.Max(1, Math.Min(point.X, right - 2));
            int endpoint = HitTest(x, point.Y).RowIndex;
            if (endpoint < 0)
            {
                if (point.Y < ColumnHeadersHeight) endpoint = first;
                else endpoint = IsBelowLastRow(point.Y) ? Rows.Count : last;
            }
            if (!force && endpoint == rangeEnd) return;
            rangeEnd = endpoint;
            int lower = Math.Min(anchorRow, endpoint);
            int upper = Math.Max(anchorRow, endpoint);
            foreach (DataGridViewRow row in Rows)
            {
                bool selected = (row.Index >= lower && row.Index <= upper) || initialSelection.Contains(row);
                if (row.Selected != selected) row.Selected = selected;
            }
        }

        private void CompleteRange()
        {
            if (!IsSelectingRange) return;
            bool additive = additiveRange;
            ResetRange();
            if (Capture) Capture = false;
            Action<bool> completed = RangeSelectionCompleted;
            if (completed != null) completed(additive);
        }

        private void ResetRange()
        {
            rangeScrollTimer.Stop();
            IsSelectingRange = false;
            anchorRow = -1;
            rangeEnd = -1;
            initialSelection.Clear();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                ResetRange();
                rangeScrollTimer.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class DoubleBufferedListView : ListView
    {
        public DoubleBufferedListView()
        {
            DoubleBuffered = true;
        }
    }

    internal sealed class IdmToolbarButtonDef
    {
        public string Label;
        public string Tooltip;
        public int IconKind;
        public Color FillColor;
        public Color RingColor;
        public Color GlyphColor;
    }

    internal sealed class IdmToolbarPanel : Panel
    {
        private readonly List<IdmToolbarButtonDef> buttons = new List<IdmToolbarButtonDef>();
        private readonly ToolTip tip = new ToolTip();
        private int hoverIndex = -1;
        private int pressedIndex = -1;
        private int lastTipIndex = -1;
        public bool IsDarkMode = false;

        public event Action<int, Rectangle> ButtonClicked;

        public void AppendButton(IdmToolbarButtonDef def)
        {
            if (def != null) buttons.Add(def);
            Invalidate();
        }

        public IdmToolbarPanel()
        {
            DoubleBuffered = true;
            Height = 68;
            BackColor = Color.White;
            Dock = DockStyle.Top;
            Cursor = Cursors.Hand;

            buttons.Add(new IdmToolbarButtonDef { Label = "Thêm URL", Tooltip = "Thêm địa chỉ tải xuống mới", IconKind = 0, FillColor = Color.FromArgb(224, 249, 244), RingColor = Color.FromArgb(13, 148, 136), GlyphColor = Color.FromArgb(5, 150, 105) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Tải tiếp", Tooltip = "Tiếp tục tải tệp đã chọn", IconKind = 1, FillColor = Color.FromArgb(219, 234, 254), RingColor = Color.FromArgb(37, 99, 235), GlyphColor = Color.FromArgb(37, 99, 235) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Dừng", Tooltip = "Tạm dừng tệp đã chọn", IconKind = 2, FillColor = Color.FromArgb(241, 245, 249), RingColor = Color.FromArgb(185, 28, 28), GlyphColor = Color.FromArgb(220, 38, 38) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Dừng hết", Tooltip = "Tạm dừng tất cả các tệp đang tải", IconKind = 3, FillColor = Color.FromArgb(255, 237, 213), RingColor = Color.FromArgb(234, 88, 12), GlyphColor = Color.FromArgb(234, 88, 12) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Xóa", Tooltip = "Xóa tệp đã chọn khỏi danh sách", IconKind = 4, FillColor = Color.FromArgb(252, 231, 243), RingColor = Color.FromArgb(225, 29, 72), GlyphColor = Color.FromArgb(220, 38, 38) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Xóa xong", Tooltip = "Xóa các tệp đã hoàn thành khỏi danh sách", IconKind = 5, FillColor = Color.FromArgb(252, 231, 243), RingColor = Color.FromArgb(219, 39, 119), GlyphColor = Color.FromArgb(219, 39, 119) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Tùy chọn", Tooltip = "Cấu hình số luồng (64/128) & Tự động bắt link", IconKind = 6, FillColor = Color.FromArgb(243, 232, 255), RingColor = Color.FromArgb(147, 51, 234), GlyphColor = Color.FromArgb(126, 34, 206) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Lập lịch", Tooltip = "Tải hàng loạt & Test nhanh IPSW.me / YouTube", IconKind = 7, FillColor = Color.FromArgb(255, 228, 230), RingColor = Color.FromArgb(225, 29, 72), GlyphColor = Color.FromArgb(190, 18, 60) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Chạy đợi", Tooltip = "Bắt đầu tải toàn bộ mục đang chờ", IconKind = 8, FillColor = Color.FromArgb(220, 252, 231), RingColor = Color.FromArgb(22, 163, 74), GlyphColor = Color.FromArgb(21, 128, 61) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Dừng đợi", Tooltip = "Dừng toàn bộ hàng đợi tải", IconKind = 9, FillColor = Color.FromArgb(255, 237, 213), RingColor = Color.FromArgb(217, 119, 6), GlyphColor = Color.FromArgb(180, 83, 9) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Grabber", Tooltip = "Duytai Site Grabber — Quét & tải toàn bộ tệp trên trang web", IconKind = 11, FillColor = Color.FromArgb(224, 242, 254), RingColor = Color.FromArgb(2, 132, 199), GlyphColor = Color.FromArgb(3, 105, 161) });
            buttons.Add(new IdmToolbarButtonDef { Label = "Test nhanh", Tooltip = "Test tải nhanh IPSW.me Mac15,12 • YouTube • Node.js ZIP", IconKind = 10, FillColor = Color.FromArgb(219, 234, 254), RingColor = Color.FromArgb(37, 99, 235), GlyphColor = Color.FromArgb(37, 99, 235) });
        }

        private Rectangle GetSlotRect(int idx)
        {
            int marginX = 6;
            int avail = Math.Max(660, Width - marginX * 2);
            int slotW = Math.Min(82, Math.Max(58, avail / buttons.Count));
            return new Rectangle(marginX + idx * slotW, 3, slotW - 2, Height - 7);
        }

        private int HitTest(Point pt)
        {
            for (int i = 0; i < buttons.Count; i++)
            {
                if (GetSlotRect(i).Contains(pt)) return i;
            }
            return -1;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            int idx = HitTest(e.Location);
            if (idx != hoverIndex)
            {
                hoverIndex = idx;
                Invalidate();
            }
            if (idx != lastTipIndex)
            {
                lastTipIndex = idx;
                tip.SetToolTip(this, idx >= 0 ? buttons[idx].Tooltip : "");
            }
            Cursor = idx >= 0 ? Cursors.Hand : Cursors.Default;
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            hoverIndex = -1;
            pressedIndex = -1;
            lastTipIndex = -1;
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                pressedIndex = HitTest(e.Location);
                Invalidate();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            int idx = HitTest(e.Location);
            int downIdx = pressedIndex;
            pressedIndex = -1;
            Invalidate();
            if (e.Button == MouseButtons.Left && idx >= 0 && idx == downIdx)
            {
                if (ButtonClicked != null)
                {
                    ButtonClicked(idx, GetSlotRect(idx));
                }
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            // Bottom subtle separator #E2E5EA
            using (Pen borderPen = new Pen(Color.FromArgb(226, 229, 234), 1f))
            {
                g.DrawLine(borderPen, 0, Height - 1, Width, Height - 1);
            }

            using (Font labelFont = new Font("Segoe UI", 8.2f, FontStyle.Regular))
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = StringAlignment.Center;
                sf.LineAlignment = StringAlignment.Near;
                sf.Trimming = StringTrimming.EllipsisCharacter;
                sf.FormatFlags = StringFormatFlags.NoWrap;

                for (int i = 0; i < buttons.Count; i++)
                {
                    IdmToolbarButtonDef btn = buttons[i];
                    Rectangle slot = GetSlotRect(i);

                    if (i == hoverIndex || i == pressedIndex)
                    {
                        Color bg = i == pressedIndex
                            ? Color.FromArgb(204, 232, 255)
                            : Color.FromArgb(232, 244, 255);
                        using (SolidBrush hb = new SolidBrush(bg))
                        using (Pen hp = new Pen(Color.FromArgb(147, 197, 253), 1f))
                        using (GraphicsPath gp = RoundedRect(slot, 5))
                        {
                            g.FillPath(hb, gp);
                            g.DrawPath(hp, gp);
                        }
                    }

                    int offset = (i == pressedIndex) ? 1 : 0;
                    int circleSize = 34;
                    int cx = slot.X + (slot.Width - circleSize) / 2 + offset;
                    int cy = slot.Y + 4 + offset;
                    Rectangle circleRect = new Rectangle(cx, cy, circleSize, circleSize);

                    using (LinearGradientBrush cBrush = new LinearGradientBrush(
                        circleRect,
                        Color.White,
                        btn.FillColor,
                        LinearGradientMode.Vertical))
                    {
                        g.FillEllipse(cBrush, circleRect);
                    }
                    using (Pen ringPen = new Pen(btn.RingColor, 1.5f))
                    {
                        g.DrawEllipse(ringPen, circleRect);
                    }

                    DrawGlyph(g, btn.IconKind, circleRect, btn.GlyphColor);

                    Rectangle textRect = new Rectangle(slot.X + 1, slot.Y + 42, slot.Width - 2, 18);
                    using (SolidBrush tb = new SolidBrush(IsDarkMode ? Color.FromArgb(241, 245, 249) : Color.FromArgb(30, 41, 59)))
                    {
                        g.DrawString(btn.Label, labelFont, tb, textRect, sf);
                    }
                }
            }
        }

        private static GraphicsPath RoundedRect(Rectangle r, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = radius * 2;
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private static void DrawGlyph(Graphics g, int kind, Rectangle r, Color c)
        {
            float mx = r.X + r.Width / 2f;
            float my = r.Y + r.Height / 2f;

            switch (kind)
            {
                case 0: // Thêm URL: Bold Green/Teal '+'
                    using (Pen p = new Pen(c, 3.2f))
                    {
                        p.StartCap = LineCap.Round;
                        p.EndCap = LineCap.Round;
                        g.DrawLine(p, mx - 7f, my, mx + 7f, my);
                        g.DrawLine(p, mx, my - 7f, mx, my + 7f);
                    }
                    break;

                case 1: // Tải tiếp: Blue triangle ▶
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        PointF[] tri = new PointF[]
                        {
                            new PointF(mx - 4.5f, my - 7f),
                            new PointF(mx + 7.5f, my),
                            new PointF(mx - 4.5f, my + 7f)
                        };
                        g.FillPolygon(b, tri);
                    }
                    break;

                case 2: // Dừng: Red/Gray square ■
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        g.FillRectangle(b, mx - 5.5f, my - 5.5f, 11f, 11f);
                    }
                    break;

                case 3: // Dừng tất cả: Stop hand
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        g.FillEllipse(b, mx - 5.5f, my - 1f, 11f, 9f);
                        using (Pen fp = new Pen(c, 2.1f))
                        {
                            fp.StartCap = LineCap.Round;
                            fp.EndCap = LineCap.Round;
                            g.DrawLine(fp, mx - 4.5f, my, mx - 5.5f, my - 6.5f);
                            g.DrawLine(fp, mx - 1.5f, my - 1f, mx - 1.5f, my - 8.5f);
                            g.DrawLine(fp, mx + 1.5f, my - 1f, mx + 2f, my - 8f);
                            g.DrawLine(fp, mx + 4.5f, my, mx + 5.5f, my - 5.5f);
                        }
                    }
                    break;

                case 4: // Xóa: Red trash can
                    DrawTrashIcon(g, mx, my, c, false);
                    break;

                case 5: // Xóa các ...: Trash can + gold star
                    DrawTrashIcon(g, mx - 1.5f, my + 1f, c, true);
                    break;

                case 6: // Tùy chọn: Gear
                    using (Pen p = new Pen(c, 2.2f))
                    {
                        g.DrawEllipse(p, mx - 5f, my - 5f, 10f, 10f);
                        for (int a = 0; a < 8; a++)
                        {
                            double ang = a * Math.PI / 4.0;
                            float x1 = mx + (float)Math.Cos(ang) * 5.5f;
                            float y1 = my + (float)Math.Sin(ang) * 5.5f;
                            float x2 = mx + (float)Math.Cos(ang) * 8.5f;
                            float y2 = my + (float)Math.Sin(ang) * 8.5f;
                            g.DrawLine(p, x1, y1, x2, y2);
                        }
                    }
                    break;

                case 7: // Lập lịch: Alarm clock
                    using (Pen p = new Pen(c, 1.8f))
                    {
                        g.DrawEllipse(p, mx - 6.5f, my - 5.5f, 13f, 13f);
                        g.DrawLine(p, mx - 6.5f, my - 6.5f, mx - 3.5f, my - 8.5f);
                        g.DrawLine(p, mx + 6.5f, my - 6.5f, mx + 3.5f, my - 8.5f);
                        g.DrawLine(p, mx, my + 1f, mx, my - 3f);
                        g.DrawLine(p, mx, my + 1f, mx + 3.5f, my + 2.5f);
                    }
                    break;

                case 8: // Bắt đầu hàng đợi: Green play over list bars
                    using (Pen p = new Pen(Color.FromArgb(148, 163, 184), 1.8f))
                    {
                        g.DrawLine(p, mx - 7f, my - 5f, mx + 1f, my - 5f);
                        g.DrawLine(p, mx - 7f, my, mx - 1f, my);
                        g.DrawLine(p, mx - 7f, my + 5f, mx + 1f, my + 5f);
                    }
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        PointF[] tri = new PointF[]
                        {
                            new PointF(mx + 1f, my - 5f),
                            new PointF(mx + 8.5f, my),
                            new PointF(mx + 1f, my + 5f)
                        };
                        g.FillPolygon(b, tri);
                    }
                    break;

                case 9: // Dừng danh sách: Orange stop over list bars
                    using (Pen p = new Pen(Color.FromArgb(148, 163, 184), 1.8f))
                    {
                        g.DrawLine(p, mx - 7f, my - 5f, mx + 1f, my - 5f);
                        g.DrawLine(p, mx - 7f, my, mx - 1f, my);
                        g.DrawLine(p, mx - 7f, my + 5f, mx + 1f, my + 5f);
                    }
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        g.FillRectangle(b, mx + 1f, my - 4f, 7f, 8f);
                    }
                    break;

                case 10: // Test nhanh: Thumbs Up
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        g.FillRectangle(b, mx - 7f, my - 1f, 3.5f, 8f);
                        PointF[] thumb = new PointF[]
                        {
                            new PointF(mx - 2.5f, my - 1f),
                            new PointF(mx + 0.5f, my - 7.5f),
                            new PointF(mx + 2.8f, my - 7.5f),
                            new PointF(mx + 2.5f, my - 2f),
                            new PointF(mx + 7.5f, my - 2f),
                            new PointF(mx + 6.5f, my + 7f),
                            new PointF(mx - 2.5f, my + 7f)
                        };
                        g.FillPolygon(b, thumb);
                    }
                    break;

                case 11: // Grabber: Globe + Spider Radar
                    using (Pen p = new Pen(c, 1.7f))
                    {
                        g.DrawEllipse(p, mx - 7f, my - 7f, 14f, 14f);
                        g.DrawEllipse(p, mx - 3.5f, my - 7f, 7f, 14f);
                        g.DrawLine(p, mx - 7f, my, mx + 7f, my);
                        g.DrawLine(p, mx, my - 7f, mx, my + 7f);
                    }
                    break;

                case 12: // Tải lại từ đầu: Circular Refresh Arrow
                    using (Pen p = new Pen(c, 2.0f))
                    {
                        p.StartCap = LineCap.Round;
                        p.EndCap = LineCap.Round;
                        g.DrawArc(p, mx - 7f, my - 7f, 14f, 14f, 35f, 285f);
                    }
                    using (SolidBrush b = new SolidBrush(c))
                    {
                        PointF[] arr = new PointF[]
                        {
                            new PointF(mx + 4.5f, my - 8.5f),
                            new PointF(mx + 8.5f, my - 3.0f),
                            new PointF(mx + 2.0f, my - 2.5f)
                        };
                        g.FillPolygon(b, arr);
                    }
                    break;
            }
        }

        private static void DrawTrashIcon(Graphics g, float mx, float my, Color c, bool withStar)
        {
            using (Pen p = new Pen(c, 1.6f))
            {
                g.DrawLine(p, mx - 6.5f, my - 5f, mx + 6.5f, my - 5f);
                g.DrawLine(p, mx - 2.5f, my - 7.5f, mx + 2.5f, my - 7.5f);
                g.DrawRectangle(p, mx - 5f, my - 4.5f, 10f, 11.5f);
                g.DrawLine(p, mx - 2f, my - 2f, mx - 2f, my + 4.5f);
                g.DrawLine(p, mx + 2f, my - 2f, mx + 2f, my + 4.5f);
            }
            if (withStar)
            {
                using (SolidBrush starBrush = new SolidBrush(Color.FromArgb(245, 158, 11)))
                {
                    float sx = mx + 6.5f;
                    float sy = my - 6.5f;
                    g.FillEllipse(starBrush, sx - 3.5f, sy - 3.5f, 7f, 7f);
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { tip.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class MainIdmForm : Form
    {
        private readonly TrayAgentContext agent;
        private readonly System.Windows.Forms.Timer syncTimer;
        private int syncBusyFlag = 0;

        private MenuStrip menuStrip;
        private IdmToolbarPanel toolbar;
        private SplitContainer split;
        private Panel leftHeaderPanel;
        private TreeView treeCategories;
        private ImageList treeImages;
        private DoubleBufferedDataGridView gridJobs;
        private ContextMenuStrip rowContextMenu;
        private ContextMenuStrip quickTestMenu;
        private StatusStrip statusStrip;
        private ToolStripStatusLabel lblStatusEngine;
        private ToolStripStatusLabel lblStatusSummary;
        private ToolStripStatusLabel lblStatusCapture;
        private ToolStripMenuItem menuViewSidebar;

        private string currentFilterTag = "all";
        private List<JobSnapshot> lastJobs = new List<JobSnapshot>();
        private readonly HashSet<string> checkedJobIds = new HashSet<string>(StringComparer.Ordinal);
        private readonly HashSet<string> pendingDeleteIds = new HashSet<string>(StringComparer.Ordinal);
        private int lastTotalCount = 0;
        private int lastActiveCount = 0;
        private long lastTotalSpeed = 0;
        private long lastGlobalLimitBps = 0;
        private long lastStateRevision = -1;
        private ToolStripMenuItem menuCtxDeleteList;
        private ToolStripMenuItem menuCtxDeleteDisk;

        public MainIdmForm(TrayAgentContext ownerAgent)
        {
            agent = ownerAgent;
            InitializeUi();

            syncTimer = new System.Windows.Forms.Timer();
            syncTimer.Interval = 750;
            syncTimer.Tick += delegate { TriggerImmediateRefresh(false); };

            VisibleChanged += delegate { UpdateSyncTimerState(); };
            Resize += delegate { UpdateSyncTimerState(); };

            UpdateSyncTimerState();
        }

        private void UpdateSyncTimerState()
        {
            if (IsDisposed || agent.IsExiting) return;
            bool activeUi = Visible && WindowState != FormWindowState.Minimized;
            if (activeUi)
            {
                int desiredInterval = lastActiveCount > 0 ? 750 : 3500;
                if (syncTimer.Interval != desiredInterval) syncTimer.Interval = desiredInterval;
                if (!syncTimer.Enabled)
                {
                    syncTimer.Start();
                    TriggerImmediateRefresh(true);
                }
            }
            else
            {
                if (syncTimer.Enabled) syncTimer.Stop();
            }
        }

        private void InitializeUi()
        {
            Text = "Duytai — Trình Tăng Tốc Tải Xuống 64-Bit (64/128 Luồng)";
            Size = new Size(1020, 620);
            MinimumSize = new Size(880, 500);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            BuildMenus();
            BuildToolbar();
            toolbar.AppendButton(new IdmToolbarButtonDef
            {
                Label = "Tải lại",
                Tooltip = "Xóa dữ liệu dở và tải lại tệp đã chọn từ đầu (0 bytes)",
                IconKind = 12,
                FillColor = Color.FromArgb(224, 242, 254),
                RingColor = Color.FromArgb(2, 132, 199),
                GlyphColor = Color.FromArgb(3, 105, 161)
            });
            BuildMainSplit();
            BuildStatusBar();
            BuildRowContextMenu();
            BuildQuickTestMenu();

            // WinForms dock z-order: Top controls added last appear highest
            Controls.Add(split);
            Controls.Add(toolbar);
            Controls.Add(menuStrip);
            Controls.Add(statusStrip);

            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (!agent.IsExiting)
                {
                    e.Cancel = true;
                    Hide();
                    agent.NotifyHiddenToTray();
                }
            };

            Shown += delegate
            {
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        bool hasExt;
                        List<string> browsers = DetectBrowsersWithExtensionStatus(out hasExt);
                        if (!hasExt && browsers.Count > 0)
                        {
                            string flagFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".ext-hint-shown");
                            if (!File.Exists(flagFile))
                            {
                                try { File.WriteAllText(flagFile, DateTime.Now.ToString("O")); } catch { }
                                string browsersJoined = string.Join(", ", browsers.ToArray());
                                agent.RunOnUiThread(new MethodInvoker(delegate
                                {
                                    agent.ShowBalloon(
                                        "Duytai 64-Bit v" + Application.ProductVersion + " — Đa Trình Duyệt",
                                        "Đã tự đăng ký Native Host cho " + browsersJoined + ". Vào Trợ giúp -> Cài Extension để bắt link không hiện Đã hủy!",
                                        ToolTipIcon.Info);
                                }));
                            }
                        }
                    }
                    catch { }
                });
            };
        }

        private void BuildMenus()
        {
            menuStrip = new MenuStrip();
            menuStrip.BackColor = Color.White;
            menuStrip.Dock = DockStyle.Top;
            menuStrip.Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            menuStrip.Renderer = new ToolStripProfessionalRenderer(new IdmWhiteColorTable());
            menuStrip.Paint += delegate(object s, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Color.FromArgb(226, 229, 234), 1))
                {
                    pe.Graphics.DrawLine(p, 0, menuStrip.Height - 1, menuStrip.Width, menuStrip.Height - 1);
                }
            };

            ToolStripMenuItem mTasks = new ToolStripMenuItem("Công việc");
            mTasks.DropDownItems.Add("Thêm tác vụ tải mới (Thêm URL)...", null, delegate { agent.ShowDownloadDialog("", null, null, null, "Thêm URL thủ công"); });
            mTasks.DropDownItems.Add("Duytai Site Grabber (Quét & tải toàn bộ tệp trên trang web)...", null, delegate { agent.ShowSiteGrabberDialog(""); });
            mTasks.DropDownItems.Add("Bộ lập lịch & Tải hàng loạt (IDM Scheduler)...", null, delegate { OpenBatchDialog(); });
            mTasks.DropDownItems.Add("Hiện/Ẩn Giỏ thả link nổi (Floating Drop Target)", null, delegate { agent.ToggleFloatingDropBox(); });
            mTasks.DropDownItems.Add(new ToolStripSeparator());
            mTasks.DropDownItems.Add("Mở thư mục Tải xuống (Downloads\\Duytai)", null, delegate { TrayAgentContext.OpenDownloadsFolder(); });
            mTasks.DropDownItems.Add("Mở trình duyệt Web UI (127.0.0.1:17890)", null, delegate { Program.OpenWebBrowserFallback(); });
            mTasks.DropDownItems.Add(new ToolStripSeparator());
            mTasks.DropDownItems.Add("Ẩn xuống khay hệ thống", null, delegate { Hide(); });
            mTasks.DropDownItems.Add("Thoát hoàn toàn Duytai", null, delegate { agent.ExitApplication(); });

            ToolStripMenuItem mFile = new ToolStripMenuItem("Tệp tin");
            mFile.DropDownItems.Add("Mở tệp đã tải", null, delegate { OpenSelectedFile(); });
            mFile.DropDownItems.Add("Mở thư mục chứa tệp", null, delegate { OpenSelectedFolder(); });
            mFile.DropDownItems.Add("Mở cửa sổ tiến trình tải (64/128 Luồng)", null, delegate { OpenSelectedProgress(); });
            mFile.DropDownItems.Add(new ToolStripSeparator());
            mFile.DropDownItems.Add("Làm mới địa chỉ tải (Refresh Expired URL)...", null, delegate { OpenRefreshUrlSelected(); });
            mFile.DropDownItems.Add("Xem trước nội dung tệp nén ZIP (ZIP Preview)...", null, delegate { OpenZipPreviewSelected(); });
            mFile.DropDownItems.Add("Quét Virus (Windows Defender) & Kiểm tra SHA-256", null, delegate { ScanAntivirusSelected(); });
            mFile.DropDownItems.Add(new ToolStripSeparator());
            mFile.DropDownItems.Add("Tải tiếp", null, delegate { ResumeSelectedJob(); });
            mFile.DropDownItems.Add("Tải lại từ đầu (0 bytes)", null, delegate { RestartSelectedJob(); });
            mFile.DropDownItems.Add("Dừng tải", null, delegate { PauseSelectedJob(); });
            mFile.DropDownItems.Add(new ToolStripSeparator());
            mFile.DropDownItems.Add("Chọn tất cả (Ctrl+A)", null, delegate { SelectAllFilteredJobs(); });
            mFile.DropDownItems.Add("Bỏ chọn tất cả", null, delegate { ClearAllSelectionAndChecks(); });
            mFile.DropDownItems.Add("Tùy chọn xóa mục đã chọn (Del)...", null, delegate { PromptDeleteSelectedJobs(); });
            mFile.DropDownItems.Add("1. Chỉ xóa khỏi danh sách Duytai (Giữ tệp trên máy)", null, delegate { DeleteSelectedJob(false); });
            mFile.DropDownItems.Add("2. Xóa khỏi Duytai & Cho thẳng vào Thùng rác (Shift+Del)", null, delegate { DeleteSelectedJob(true); });

            ToolStripMenuItem mDownload = new ToolStripMenuItem("Tải xuống");
            mDownload.DropDownItems.Add("Bắt đầu tải toàn bộ hàng đợi", null, delegate { StartAllQueuedJobs(); });
            mDownload.DropDownItems.Add("Dừng tất cả các tệp đang tải", null, delegate { agent.PauseAllActiveJobsAsync(); });
            mDownload.DropDownItems.Add("Xóa các mục đã hoàn thành", null, delegate { ClearCompletedJobs(); });
            mDownload.DropDownItems.Add(new ToolStripSeparator());

            ToolStripMenuItem mLimit = new ToolStripMenuItem("Giới hạn tốc độ toàn cục");
            mLimit.DropDownItems.Add("Không giới hạn (Max Speed)", null, delegate { SetGlobalSpeedLimit(0); });
            mLimit.DropDownItems.Add("50 MB/s", null, delegate { SetGlobalSpeedLimit(50L * 1024 * 1024); });
            mLimit.DropDownItems.Add("10 MB/s", null, delegate { SetGlobalSpeedLimit(10L * 1024 * 1024); });
            mLimit.DropDownItems.Add("5 MB/s", null, delegate { SetGlobalSpeedLimit(5L * 1024 * 1024); });
            mLimit.DropDownItems.Add("1 MB/s", null, delegate { SetGlobalSpeedLimit(1L * 1024 * 1024); });
            mDownload.DropDownItems.Add(mLimit);

            mDownload.DropDownItems.Add("Tùy chọn (Số luồng & Tự bắt link)...", null, delegate { OpenOptionsDialog(); });

            ToolStripMenuItem mView = new ToolStripMenuItem("Hiển thị");
            menuViewSidebar = new ToolStripMenuItem("Hiển thị khung Thể loại bên trái");
            menuViewSidebar.Checked = true;
            menuViewSidebar.Click += delegate
            {
                bool show = !menuViewSidebar.Checked;
                menuViewSidebar.Checked = show;
                split.Panel1Collapsed = !show;
            };
            mView.DropDownItems.Add(menuViewSidebar);
            mView.DropDownItems.Add("Hiện/Ẩn Giỏ thả link nổi (Floating Drop Target)", null, delegate { agent.ToggleFloatingDropBox(); });
            mView.DropDownItems.Add("Chế độ Giao diện Tối / Sáng (IDM Dark Mode)", null, delegate { ToggleDarkTheme(); });
            mView.DropDownItems.Add(new ToolStripSeparator());
            mView.DropDownItems.Add("Làm mới danh sách ngay (F5)", null, delegate { TriggerImmediateRefresh(); });

            ToolStripMenuItem mHelp = new ToolStripMenuItem("Trợ giúp");
            mHelp.DropDownItems.Add("Test tải IPSW.me Mac15,12 (Apple Firmware)", null, delegate
            {
                agent.StartQuickDownload("https://ipsw.me/download/Mac15,12/23F79/", "", agent.DefaultThreads, "Test IPSW.me");
            });
            mHelp.DropDownItems.Add("Test tải YouTube KxMqSz8qVSg", null, delegate
            {
                agent.StartQuickDownload("https://www.youtube.com/watch?v=KxMqSz8qVSg", "", agent.DefaultThreads, "Test YouTube");
            });
            mHelp.DropDownItems.Add("Test tải Node.js x64 ZIP", null, delegate
            {
                agent.StartQuickDownload("https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip", "node-v22.14.0-win-x64.zip", agent.DefaultThreads, "Test Node.js ZIP");
            });
            mHelp.DropDownItems.Add(new ToolStripSeparator());
            mHelp.DropDownItems.Add("Cài Extension Trình duyệt (Bắt link không \"Đã hủy\")...", null, delegate
            {
                OpenBrowserExtensionInstaller();
            });
            mHelp.DropDownItems.Add("Kiểm tra cập nhật (GitHub Releases)...", null, delegate
            {
                agent.CheckForUpdatesAsync(this);
            });
            mHelp.DropDownItems.Add("Giới thiệu Duytai 64-Bit", null, delegate
            {
                agent.ShowBalloon(
                    "Duytai 64-Bit v" + Application.ProductVersion + " (DOANDUY)",
                    "Engine: 64/128-Luồng + Sparse Pre-Allocation • Tự động bắt link Clipboard & Trình duyệt.",
                    ToolTipIcon.Info);
            });

            menuStrip.Items.Add(mTasks);
            menuStrip.Items.Add(mFile);
            menuStrip.Items.Add(mDownload);
            menuStrip.Items.Add(mView);
            menuStrip.Items.Add(mHelp);
        }

        private void BuildToolbar()
        {
            toolbar = new IdmToolbarPanel();
            toolbar.ButtonClicked += delegate(int idx, Rectangle slotRect)
            {
                switch (idx)
                {
                    case 0: // Thêm URL
                        agent.ShowDownloadDialog("", null, null, null, "Thêm URL thủ công");
                        break;
                    case 1: // Tải tiếp
                        ResumeSelectedJob();
                        break;
                    case 2: // Dừng
                        PauseSelectedJob();
                        break;
                    case 3: // Dừng tất cả
                        agent.PauseAllActiveJobsAsync();
                        break;
                    case 4: // Xóa
                        PromptDeleteSelectedJobs();
                        break;
                    case 5: // Xóa các ...
                        ClearCompletedJobs();
                        break;
                    case 6: // Tùy chọn
                        OpenOptionsDialog();
                        break;
                    case 7: // Lập lịch
                        OpenBatchDialog();
                        break;
                    case 8: // Bắt đầu ...
                        StartAllQueuedJobs();
                        break;
                    case 9: // Dừng da...
                        agent.PauseAllActiveJobsAsync();
                        break;
                    case 10: // Grabber
                        agent.ShowSiteGrabberDialog("");
                        break;
                    case 11: // Test nhanh
                        quickTestMenu.Show(toolbar, new Point(slotRect.Left, toolbar.Height - 2));
                        break;
                    case 12: // Tải lại
                        RestartSelectedJob();
                        break;
                }
            };
        }

        private void BuildMainSplit()
        {
            split = new SplitContainer();
            split.Size = new Size(1000, 500);
            split.Dock = DockStyle.Fill;
            split.Orientation = Orientation.Vertical;
            split.SplitterWidth = 3;
            split.FixedPanel = FixedPanel.Panel1;
            split.SplitterDistance = 165;
            split.BackColor = Color.FromArgb(226, 229, 234);

            split.Panel1.BackColor = Color.White;
            split.Panel2.BackColor = Color.White;

            // Left Panel Header ("Thể loại" + close '✕')
            leftHeaderPanel = new Panel();
            leftHeaderPanel.Dock = DockStyle.Top;
            leftHeaderPanel.Height = 24;
            leftHeaderPanel.BackColor = Color.FromArgb(245, 246, 248);
            leftHeaderPanel.Paint += delegate(object s, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Color.FromArgb(226, 229, 234), 1))
                {
                    pe.Graphics.DrawLine(p, 0, leftHeaderPanel.Height - 1, leftHeaderPanel.Width, leftHeaderPanel.Height - 1);
                }
            };

            Label lblCatHeader = new Label();
            lblCatHeader.Text = "Thể loại";
            lblCatHeader.Location = new Point(8, 4);
            lblCatHeader.AutoSize = true;
            lblCatHeader.ForeColor = Color.FromArgb(51, 65, 85);
            lblCatHeader.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);

            Label btnHideSidebar = new Label();
            btnHideSidebar.Text = "✕";
            btnHideSidebar.Dock = DockStyle.Right;
            btnHideSidebar.Width = 22;
            btnHideSidebar.TextAlign = ContentAlignment.MiddleCenter;
            btnHideSidebar.ForeColor = Color.FromArgb(100, 116, 139);
            btnHideSidebar.Cursor = Cursors.Hand;
            btnHideSidebar.Click += delegate
            {
                split.Panel1Collapsed = true;
                if (menuViewSidebar != null) menuViewSidebar.Checked = false;
            };

            leftHeaderPanel.Controls.Add(lblCatHeader);
            leftHeaderPanel.Controls.Add(btnHideSidebar);

            // TreeView Categories
            treeImages = BuildCategoryImageList();
            treeCategories = new TreeView();
            treeCategories.Dock = DockStyle.Fill;
            treeCategories.BorderStyle = BorderStyle.None;
            treeCategories.BackColor = Color.White;
            treeCategories.ShowLines = true;
            treeCategories.ShowPlusMinus = true;
            treeCategories.ShowRootLines = true;
            treeCategories.HideSelection = false;
            treeCategories.ItemHeight = 21;
            treeCategories.ImageList = treeImages;
            treeCategories.Font = new Font("Segoe UI", 9f, FontStyle.Regular);

            TreeNode nodeAll = new TreeNode("Tất cả", 0, 0) { Tag = "all" };
            nodeAll.Nodes.Add(new TreeNode("Dữ liệu nén", 1, 1) { Tag = "cat:Compressed" });
            nodeAll.Nodes.Add(new TreeNode("Tài liệu", 2, 2) { Tag = "cat:Documents" });
            nodeAll.Nodes.Add(new TreeNode("Âm nhạc", 3, 3) { Tag = "cat:Music" });
            nodeAll.Nodes.Add(new TreeNode("Chương trình", 4, 4) { Tag = "cat:Programs" });
            nodeAll.Nodes.Add(new TreeNode("Video", 5, 5) { Tag = "cat:Video" });
            nodeAll.Nodes.Add(new TreeNode("Firmware / ISO", 6, 6) { Tag = "cat:Firmware_ISO" });

            TreeNode nodeUnfinished = new TreeNode("Chưa tải xong", 7, 7) { Tag = "unfinished" };
            TreeNode nodeFinished = new TreeNode("Đã tải xong", 8, 8) { Tag = "finished" };
            TreeNode nodeGrabber = new TreeNode("Grabber Project", 9, 9) { Tag = "grabber" };
            TreeNode nodeQueue = new TreeNode("Danh sách chờ tải", 10, 10) { Tag = "queued" };

            treeCategories.Nodes.Add(nodeAll);
            treeCategories.Nodes.Add(nodeUnfinished);
            treeCategories.Nodes.Add(nodeFinished);
            treeCategories.Nodes.Add(nodeGrabber);
            treeCategories.Nodes.Add(nodeQueue);
            nodeAll.Expand();
            treeCategories.SelectedNode = nodeAll;

            treeCategories.AfterSelect += delegate(object s, TreeViewEventArgs e)
            {
                if (e.Node != null && e.Node.Tag != null)
                {
                    currentFilterTag = e.Node.Tag.ToString();
                    RenderJobsGrid(lastJobs);
                }
            };
            treeCategories.NodeMouseDoubleClick += delegate(object s, TreeNodeMouseClickEventArgs e)
            {
                if (e.Node != null && string.Equals(e.Node.Tag as string, "grabber", StringComparison.Ordinal))
                {
                    agent.ShowSiteGrabberDialog("");
                }
            };

            split.Panel1.Controls.Add(treeCategories);
            split.Panel1.Controls.Add(leftHeaderPanel);

            // Right Panel DataGridView
            gridJobs = new DoubleBufferedDataGridView();
            gridJobs.Dock = DockStyle.Fill;
            gridJobs.BackgroundColor = Color.White;
            gridJobs.BorderStyle = BorderStyle.None;
            gridJobs.CellBorderStyle = DataGridViewCellBorderStyle.Single;
            gridJobs.GridColor = Color.FromArgb(234, 234, 234);
            gridJobs.RowHeadersVisible = false;
            gridJobs.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            gridJobs.MultiSelect = true;
            gridJobs.ReadOnly = true;
            gridJobs.AllowUserToAddRows = false;
            gridJobs.AllowUserToDeleteRows = false;
            gridJobs.AllowUserToResizeRows = false;
            gridJobs.EnableHeadersVisualStyles = false;
            gridJobs.ColumnHeadersBorderStyle = DataGridViewHeaderBorderStyle.Single;
            gridJobs.ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            gridJobs.ColumnHeadersHeight = 25;
            gridJobs.RowTemplate.Height = 23;

            gridJobs.ColumnHeadersDefaultCellStyle.BackColor = Color.FromArgb(248, 249, 251);
            gridJobs.ColumnHeadersDefaultCellStyle.ForeColor = Color.FromArgb(30, 41, 59);
            gridJobs.ColumnHeadersDefaultCellStyle.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular);
            gridJobs.ColumnHeadersDefaultCellStyle.Alignment = DataGridViewContentAlignment.MiddleLeft;
            gridJobs.ColumnHeadersDefaultCellStyle.SelectionBackColor = Color.FromArgb(248, 249, 251);

            gridJobs.DefaultCellStyle.BackColor = Color.White;
            gridJobs.DefaultCellStyle.ForeColor = Color.FromArgb(15, 23, 42);
            gridJobs.DefaultCellStyle.SelectionBackColor = Color.FromArgb(0, 120, 215);
            gridJobs.DefaultCellStyle.SelectionForeColor = Color.White;
            gridJobs.DefaultCellStyle.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular);

            DataGridViewTextBoxColumn chkCol = CreateCol("colCheck", "☐", 30, DataGridViewContentAlignment.MiddleCenter);
            chkCol.Resizable = DataGridViewTriState.False;
            gridJobs.Columns.Add(chkCol);
            gridJobs.Columns.Add(CreateCol("colName", "Tên tệp ▲", 200, DataGridViewContentAlignment.MiddleLeft));
            gridJobs.Columns.Add(CreateCol("colQueue", "Kiểu chờ tải", 90, DataGridViewContentAlignment.MiddleLeft));
            gridJobs.Columns.Add(CreateCol("colSize", "Kích thước", 84, DataGridViewContentAlignment.MiddleRight));
            gridJobs.Columns.Add(CreateCol("colStatus", "Trạng thái", 98, DataGridViewContentAlignment.MiddleLeft));
            gridJobs.Columns.Add(CreateCol("colEta", "Thời gian còn lại", 94, DataGridViewContentAlignment.MiddleLeft));
            gridJobs.Columns.Add(CreateCol("colSpeed", "Tốc độ truyền", 90, DataGridViewContentAlignment.MiddleRight));
            gridJobs.Columns.Add(CreateCol("colLastTry", "Thử tải lần cuối", 122, DataGridViewContentAlignment.MiddleLeft));
            DataGridViewTextBoxColumn descCol = CreateCol("colDesc", "Mô tả", 150, DataGridViewContentAlignment.MiddleLeft);
            descCol.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill;
            descCol.MinimumWidth = 120;
            gridJobs.Columns.Add(descCol);

            gridJobs.CellClick += delegate(object s, DataGridViewCellEventArgs e)
            {
                if (e.RowIndex >= 0 && e.ColumnIndex == 0)
                {
                    JobSnapshot j = gridJobs.Rows[e.RowIndex].Tag as JobSnapshot;
                    if (j != null)
                    {
                        if (!checkedJobIds.Remove(j.Id)) checkedJobIds.Add(j.Id);
                        SetCellIfChanged(gridJobs.Rows[e.RowIndex].Cells[0], checkedJobIds.Contains(j.Id) ? "☑" : "☐");
                        UpdateCheckHeaderGlyph();
                        RefreshStatusSummaryText();
                    }
                }
            };
            gridJobs.ColumnHeaderMouseClick += delegate(object s, DataGridViewCellMouseEventArgs e)
            {
                if (e.ColumnIndex == 0 && gridJobs.Rows.Count > 0)
                {
                    bool allChecked = true;
                    for (int i = 0; i < gridJobs.Rows.Count; i++)
                    {
                        JobSnapshot j = gridJobs.Rows[i].Tag as JobSnapshot;
                        if (j != null && !checkedJobIds.Contains(j.Id)) { allChecked = false; break; }
                    }
                    for (int i = 0; i < gridJobs.Rows.Count; i++)
                    {
                        JobSnapshot j = gridJobs.Rows[i].Tag as JobSnapshot;
                        if (j == null) continue;
                        if (allChecked) checkedJobIds.Remove(j.Id);
                        else checkedJobIds.Add(j.Id);
                        SetCellIfChanged(gridJobs.Rows[i].Cells[0], checkedJobIds.Contains(j.Id) ? "☑" : "☐");
                    }
                    UpdateCheckHeaderGlyph();
                    RefreshStatusSummaryText();
                }
            };
            gridJobs.SelectionChanged += delegate { if (!gridJobs.IsSelectingRange) RefreshStatusSummaryText(); };
            gridJobs.RangeSelectionCompleted += ApplyDraggedSelection;
            gridJobs.CellDoubleClick += delegate(object s, DataGridViewCellEventArgs e)
            {
                if (e.RowIndex >= 0 && e.ColumnIndex > 0) HandleRowDoubleClick(e.RowIndex);
            };
            gridJobs.MouseDown += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Right)
                {
                    DataGridView.HitTestInfo hit = gridJobs.HitTest(e.X, e.Y);
                    if (hit.RowIndex >= 0)
                    {
                        // Preserve multi-selection when right-clicking inside an already selected row
                        if (!gridJobs.Rows[hit.RowIndex].Selected)
                        {
                            gridJobs.ClearSelection();
                            gridJobs.Rows[hit.RowIndex].Selected = true;
                        }
                        rowContextMenu.Show(gridJobs, e.Location);
                    }
                }
            };
            gridJobs.KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Delete)
                {
                    if (e.Shift) DeleteSelectedJob(true);
                    else PromptDeleteSelectedJobs();
                    e.Handled = true;
                }
                else if (e.Control && e.KeyCode == Keys.A)
                {
                    SelectAllFilteredJobs();
                    e.Handled = true;
                }
                else if (e.KeyCode == Keys.Space && gridJobs.SelectedRows.Count > 0)
                {
                    ToggleCheckedForSelectedRows();
                    e.Handled = true;
                }
                else if (e.KeyCode == Keys.Escape && checkedJobIds.Count > 0)
                {
                    ClearAllSelectionAndChecks();
                    e.Handled = true;
                }
                else if (e.KeyCode == Keys.F5) TriggerImmediateRefresh();
                else if (e.KeyCode == Keys.Enter && gridJobs.SelectedRows.Count > 0)
                {
                    HandleRowDoubleClick(gridJobs.SelectedRows[0].Index);
                }
            };

            split.Panel2.Controls.Add(gridJobs);
        }

        private static DataGridViewTextBoxColumn CreateCol(string name, string header, int width, DataGridViewContentAlignment align)
        {
            DataGridViewTextBoxColumn col = new DataGridViewTextBoxColumn();
            col.Name = name;
            col.HeaderText = header;
            col.Width = width;
            col.SortMode = DataGridViewColumnSortMode.NotSortable;
            col.DefaultCellStyle.Alignment = align;
            return col;
        }

        private static ImageList BuildCategoryImageList()
        {
            ImageList list = new ImageList();
            list.ImageSize = new Size(16, 16);
            list.ColorDepth = ColorDepth.Depth32Bit;

            IntPtr forceHandle = list.Handle; // Ensure native HIMAGELIST is created

            Color[] colors = new Color[]
            {
                Color.FromArgb(245, 158, 11),  // 0: All (Gold folder)
                Color.FromArgb(217, 119, 6),   // 1: Compressed
                Color.FromArgb(16, 185, 129),  // 2: Documents
                Color.FromArgb(236, 72, 153),  // 3: Music
                Color.FromArgb(59, 130, 246),  // 4: Programs
                Color.FromArgb(147, 51, 234),  // 5: Video
                Color.FromArgb(14, 116, 144),  // 6: Firmware / ISO
                Color.FromArgb(249, 115, 22),  // 7: Unfinished
                Color.FromArgb(34, 197, 94),   // 8: Finished
                Color.FromArgb(100, 116, 139), // 9: Grabber
                Color.FromArgb(14, 165, 233)   // 10: Queue
            };

            for (int i = 0; i < colors.Length; i++)
            {
                using (Bitmap bmp = new Bitmap(16, 16, PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.Clear(Color.Transparent);
                        using (SolidBrush tabBrush = new SolidBrush(colors[i]))
                        {
                            g.FillRectangle(tabBrush, 2, 3, 5, 3);
                            g.FillRectangle(tabBrush, 2, 5, 12, 8);
                        }
                        using (Pen outline = new Pen(Color.FromArgb(180, 30, 41, 59), 0.8f))
                        {
                            g.DrawRectangle(outline, 2, 5, 11, 7);
                        }
                    }
                    list.Images.Add(bmp);
                }
            }
            return list;
        }

        private void BuildStatusBar()
        {
            statusStrip = new StatusStrip();
            statusStrip.BackColor = Color.FromArgb(248, 249, 251);
            statusStrip.SizingGrip = true;
            statusStrip.Font = new Font("Segoe UI", 8.25f, FontStyle.Regular);

            lblStatusEngine = new ToolStripStatusLabel("● Engine: Đang kết nối 127.0.0.1:17890...");
            lblStatusEngine.ForeColor = Color.FromArgb(5, 150, 105);

            lblStatusSummary = new ToolStripStatusLabel("0 mục") { Spring = true, TextAlign = ContentAlignment.MiddleLeft };
            lblStatusCapture = new ToolStripStatusLabel();
            UpdateCaptureStatusLabel();

            statusStrip.Items.Add(lblStatusEngine);
            statusStrip.Items.Add(new ToolStripSeparator());
            statusStrip.Items.Add(lblStatusSummary);
            statusStrip.Items.Add(new ToolStripSeparator());
            statusStrip.Items.Add(lblStatusCapture);
        }

        internal void UpdateCaptureStatusLabel()
        {
            if (lblStatusCapture == null) return;
            string powerText = GetPowerStatusText();
            lblStatusCapture.Text = string.Format(
                "Bắt Clipboard: {0} | Bắt Trình duyệt: {1} | Mặc định: {2} Luồng | {3}",
                agent.ClipboardEnabled ? "BẬT" : "TẮT",
                agent.BrowserInterceptEnabled ? "BẬT" : "TẮT",
                agent.DefaultThreads,
                powerText);
        }

        internal static string GetPowerStatusText()
        {
            try
            {
                TrayAgentContext.SYSTEM_POWER_STATUS sps;
                if (TrayAgentContext.GetSystemPowerStatus(out sps))
                {
                    if (sps.ACLineStatus == 1)
                        return "⚡ Nguồn điện: AC (Max công suất)";
                    if (sps.ACLineStatus == 0)
                        return string.Format("🔋 Pin: {0}% (Tiết kiệm pin)", sps.BatteryLifePercent);
                }
            }
            catch { }
            return "⚡ Nguồn: Tiêu chuẩn";
        }

        private void BuildRowContextMenu()
        {
            rowContextMenu = new ContextMenuStrip();
            rowContextMenu.Font = new Font("Segoe UI", 9f);
            rowContextMenu.Items.Add("Mở cửa sổ tiến trình tải", null, delegate { OpenSelectedProgress(); });
            rowContextMenu.Items.Add("Mở tệp", null, delegate { OpenSelectedFile(); });
            rowContextMenu.Items.Add("Mở thư mục chứa tệp", null, delegate { OpenSelectedFolder(); });
            rowContextMenu.Items.Add(new ToolStripSeparator());
            rowContextMenu.Items.Add("Tải tiếp", null, delegate { ResumeSelectedJob(); });
            rowContextMenu.Items.Add("Tải lại từ đầu (0 bytes)", null, delegate { RestartSelectedJob(); });
            rowContextMenu.Items.Add("Tạm dừng", null, delegate { PauseSelectedJob(); });
            rowContextMenu.Items.Add(new ToolStripSeparator());
            rowContextMenu.Items.Add("Làm mới địa chỉ tải (Refresh Expired URL)...", null, delegate { OpenRefreshUrlSelected(); });
            rowContextMenu.Items.Add("Xem trước nội dung tệp ZIP (ZIP Preview)...", null, delegate { OpenZipPreviewSelected(); });
            rowContextMenu.Items.Add("Quét Virus (Windows Defender) & Kiểm tra SHA-256", null, delegate { ScanAntivirusSelected(); });
            rowContextMenu.Items.Add(new ToolStripSeparator());
            rowContextMenu.Items.Add("Sao chép URL", null, delegate
            {
                JobSnapshot job = GetSelectedJob();
                if (job != null && !string.IsNullOrEmpty(job.Url))
                {
                    try
                    {
                        Clipboard.SetText(job.Url);
                        agent.RememberClipboardText(job.Url);
                    }
                    catch { }
                }
            });
            rowContextMenu.Items.Add("Chọn tất cả (Ctrl+A)", null, delegate { SelectAllFilteredJobs(); });
            rowContextMenu.Items.Add("Bỏ chọn tất cả", null, delegate { ClearAllSelectionAndChecks(); });
            menuCtxDeleteList = new ToolStripMenuItem("📋 1. Chỉ xóa khỏi Duytai (Giữ tệp trên máy)", null, delegate { DeleteSelectedJob(false); });
            menuCtxDeleteDisk = new ToolStripMenuItem("🗑️ 2. Xóa khỏi Duytai & Cho thẳng vào Thùng rác (Shift+Del)", null, delegate { DeleteSelectedJob(true); });
            rowContextMenu.Items.Add(menuCtxDeleteList);
            rowContextMenu.Items.Add(menuCtxDeleteDisk);
            rowContextMenu.Opening += delegate
            {
                int cnt = GetTargetJobs().Count;
                if (cnt > 1)
                {
                    menuCtxDeleteList.Text = string.Format("📋 1. Chỉ xóa {0} mục đã chọn khỏi Duytai (Giữ tệp)", cnt);
                    menuCtxDeleteDisk.Text = string.Format("🗑️ 2. Xóa {0} mục khỏi Duytai & Cho thẳng vào Thùng rác (Shift+Del)", cnt);
                }
                else
                {
                    menuCtxDeleteList.Text = "📋 1. Chỉ xóa khỏi Duytai (Giữ tệp trên máy)";
                    menuCtxDeleteDisk.Text = "🗑️ 2. Xóa khỏi Duytai & Cho thẳng vào Thùng rác (Shift+Del)";
                }
            };
        }

        private void BuildQuickTestMenu()
        {
            quickTestMenu = new ContextMenuStrip();
            quickTestMenu.Font = new Font("Segoe UI", 9f);
            quickTestMenu.Items.Add("Test tải IPSW.me Mac15,12 (Apple Firmware)", null, delegate
            {
                agent.StartQuickDownload("https://ipsw.me/download/Mac15,12/23F79/", "", agent.DefaultThreads, "Quick Test IPSW");
            });
            quickTestMenu.Items.Add("Test tải YouTube KxMqSz8qVSg", null, delegate
            {
                agent.StartQuickDownload("https://www.youtube.com/watch?v=KxMqSz8qVSg", "", agent.DefaultThreads, "Quick Test YouTube");
            });
            quickTestMenu.Items.Add("Test tải Node.js x64 ZIP (v22.14.0)", null, delegate
            {
                agent.StartQuickDownload("https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip", "node-v22.14.0-win-x64.zip", agent.DefaultThreads, "Quick Test Node.js");
            });
            quickTestMenu.Items.Add(new ToolStripSeparator());
            quickTestMenu.Items.Add("Mở Giao diện Web Dashboard (127.0.0.1:17890)", null, delegate { Program.OpenWebBrowserFallback(); });
        }

        internal void TriggerImmediateRefresh()
        {
            TriggerImmediateRefresh(true);
        }

        internal void TriggerImmediateRefresh(bool forceFull)
        {
            if (IsDisposed || agent.IsExiting) return;
            if (!Visible || WindowState == FormWindowState.Minimized) return;
            if (Interlocked.CompareExchange(ref syncBusyFlag, 1, 0) != 0) return;

            long knownRev = lastStateRevision;
            bool tryHealthSkip = !forceFull && lastActiveCount == 0 && knownRev >= 0;

            ThreadPool.QueueUserWorkItem(delegate
            {
                JobsSnapshotResponse snapshot = null;
                bool skippedUnchanged = false;
                long healthSpeed = 0;
                int healthActive = 0;
                long healthLimit = 0;
                try
                {
                    if (tryHealthSkip)
                    {
                        long rev;
                        if (TrayAgentContext.FetchHealthRevision(1000, out rev, out healthActive, out healthSpeed, out healthLimit) &&
                            healthActive == 0 && rev == knownRev)
                        {
                            skippedUnchanged = true;
                        }
                    }
                    if (!skippedUnchanged)
                    {
                        snapshot = TrayAgentContext.FetchJobsSnapshot(1800);
                    }
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref syncBusyFlag, 0);
                }

                try
                {
                    if (!IsDisposed)
                    {
                        agent.RunOnUiThread(new MethodInvoker(delegate
                        {
                            if (IsDisposed || agent.IsExiting) return;
                            try
                            {
                                if (skippedUnchanged)
                                {
                                    lblStatusEngine.Text = "● Engine: 127.0.0.1:17890 (Sẵn sàng)";
                                    lblStatusEngine.ForeColor = Color.FromArgb(5, 150, 105);
                                    if (lastGlobalLimitBps != healthLimit)
                                    {
                                        lastGlobalLimitBps = healthLimit;
                                        RefreshStatusSummaryText();
                                    }
                                    UpdateSyncTimerState();
                                    return;
                                }
                                if (snapshot != null)
                                {
                                    lastStateRevision = snapshot.Revision;
                                    lastJobs = snapshot.Jobs;
                                    RenderJobsGrid(lastJobs);
                                    UpdateStatusSummary(snapshot);
                                    UpdateSyncTimerState();
                                }
                                else
                                {
                                    lblStatusEngine.Text = "○ Engine đang khởi động (127.0.0.1:17890)...";
                                    lblStatusEngine.ForeColor = Color.FromArgb(217, 119, 6);
                                }
                            }
                            catch { }
                        }));
                    }
                }
                catch { }
            });
        }

        private void UpdateStatusSummary(JobsSnapshotResponse snap)
        {
            int activeCount = 0;
            long totalSpeed = 0;
            for (int i = 0; i < snap.Jobs.Count; i++)
            {
                if (IdmFormat.IsActiveStatus(snap.Jobs[i].Status))
                {
                    activeCount++;
                    totalSpeed += snap.Jobs[i].CurrentSpeedBps;
                }
            }
            lblStatusEngine.Text = "● Engine: 127.0.0.1:17890 (Sẵn sàng)";
            lblStatusEngine.ForeColor = Color.FromArgb(5, 150, 105);

            lastTotalCount = snap.Jobs.Count;
            lastActiveCount = activeCount;
            lastTotalSpeed = totalSpeed;
            lastGlobalLimitBps = snap.GlobalLimitBps;
            RefreshStatusSummaryText();
            agent.UpdateFloatingDropBox(totalSpeed, activeCount);
        }

        private void RefreshStatusSummaryText()
        {
            if (lblStatusSummary == null) return;
            string speedStr = lastTotalSpeed > 0 ? (" • Tổng tốc độ: " + IdmFormat.FormatSpeed(lastTotalSpeed, false)) : "";
            string limitStr = lastGlobalLimitBps > 0 ? (" • Giới hạn: " + IdmFormat.FormatSpeed(lastGlobalLimitBps, false)) : "";
            int selCount = GetTargetJobs().Count;
            string selStr = selCount > 1 ? string.Format(" • Đã chọn: {0} mục", selCount) : "";
            lblStatusSummary.Text = string.Format("Tổng: {0} tệp ({1} đang tải){2}{3}{4}", lastTotalCount, lastActiveCount, selStr, speedStr, limitStr);
        }

        private void UpdateCheckHeaderGlyph()
        {
            if (gridJobs == null || gridJobs.Columns.Count == 0) return;
            bool allChecked = gridJobs.Rows.Count > 0;
            for (int i = 0; i < gridJobs.Rows.Count; i++)
            {
                JobSnapshot j = gridJobs.Rows[i].Tag as JobSnapshot;
                if (j == null || !checkedJobIds.Contains(j.Id)) { allChecked = false; break; }
            }
            gridJobs.Columns[0].HeaderText = allChecked ? "☑" : "☐";
        }

        private void SelectAllFilteredJobs()
        {
            for (int i = 0; i < gridJobs.Rows.Count; i++)
            {
                gridJobs.Rows[i].Selected = true;
                JobSnapshot j = gridJobs.Rows[i].Tag as JobSnapshot;
                if (j != null) checkedJobIds.Add(j.Id);
                SetCellIfChanged(gridJobs.Rows[i].Cells[0], "☑");
            }
            UpdateCheckHeaderGlyph();
            RefreshStatusSummaryText();
        }

        private void ClearAllSelectionAndChecks()
        {
            checkedJobIds.Clear();
            gridJobs.ClearSelection();
            for (int i = 0; i < gridJobs.Rows.Count; i++)
            {
                SetCellIfChanged(gridJobs.Rows[i].Cells[0], "☐");
            }
            UpdateCheckHeaderGlyph();
            RefreshStatusSummaryText();
        }

        private void ApplyDraggedSelection(bool additive)
        {
            foreach (DataGridViewRow row in gridJobs.Rows)
            {
                JobSnapshot job = row.Tag as JobSnapshot;
                if (job == null) continue;
                if (row.Selected) checkedJobIds.Add(job.Id);
                else if (!additive) checkedJobIds.Remove(job.Id);
                bool isChecked = checkedJobIds.Contains(job.Id);
                if (row.Selected != isChecked) row.Selected = isChecked;
                SetCellIfChanged(row.Cells[0], isChecked ? "☑" : "☐");
            }
            RenderJobsGrid(lastJobs);
        }

        private void ToggleCheckedForSelectedRows()
        {
            for (int i = 0; i < gridJobs.SelectedRows.Count; i++)
            {
                DataGridViewRow r = gridJobs.SelectedRows[i];
                JobSnapshot j = r.Tag as JobSnapshot;
                if (j == null) continue;
                if (!checkedJobIds.Remove(j.Id)) checkedJobIds.Add(j.Id);
                SetCellIfChanged(r.Cells[0], checkedJobIds.Contains(j.Id) ? "☑" : "☐");
            }
            UpdateCheckHeaderGlyph();
            RefreshStatusSummaryText();
        }

        private List<JobSnapshot> FilterJobs(List<JobSnapshot> jobs)
        {
            List<JobSnapshot> result = new List<JobSnapshot>();
            for (int i = 0; i < jobs.Count; i++)
            {
                JobSnapshot j = jobs[i];
                if (pendingDeleteIds.Contains(j.Id)) continue;
                string st = (j.Status ?? "").ToLowerInvariant();
                if (currentFilterTag == "all")
                {
                    result.Add(j);
                }
                else if (currentFilterTag == "unfinished")
                {
                    if (st != "completed") result.Add(j);
                }
                else if (currentFilterTag == "finished")
                {
                    if (st == "completed") result.Add(j);
                }
                else if (currentFilterTag == "queued")
                {
                    if (st == "queued" || st == "paused") result.Add(j);
                }
                else if (currentFilterTag == "grabber")
                {
                    if (j.ResolverType == "youtube" || j.ResolverType == "ipsw") result.Add(j);
                }
                else if (currentFilterTag.StartsWith("cat:", StringComparison.Ordinal))
                {
                    string targetCat = currentFilterTag.Substring(4);
                    if (string.Equals(j.CategoryFolder, targetCat, StringComparison.OrdinalIgnoreCase))
                    {
                        result.Add(j);
                    }
                }
            }
            return result;
        }

        private void RenderJobsGrid(List<JobSnapshot> allJobs)
        {
            // Keep row identities stable under the pointer while the progress poll is updating jobs.
            if (gridJobs.IsSelectingRange) return;
            List<JobSnapshot> filtered = FilterJobs(allJobs);
            HashSet<string> selectedIds = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < gridJobs.SelectedRows.Count; i++)
            {
                JobSnapshot selJob = gridJobs.SelectedRows[i].Tag as JobSnapshot;
                if (selJob != null) selectedIds.Add(selJob.Id);
            }
            int firstVisible = gridJobs.FirstDisplayedScrollingRowIndex;

            // Adjust row count in-place to eliminate flicker
            while (gridJobs.Rows.Count > filtered.Count)
            {
                gridJobs.Rows.RemoveAt(gridJobs.Rows.Count - 1);
            }
            while (gridJobs.Rows.Count < filtered.Count)
            {
                gridJobs.Rows.Add();
            }

            bool restoredAnySelection = false;
            for (int i = 0; i < filtered.Count; i++)
            {
                JobSnapshot j = filtered[i];
                DataGridViewRow row = gridJobs.Rows[i];
                row.Tag = j;

                string queueType = MapCategoryDisplay(j.CategoryFolder);
                string sizeStr = j.TotalBytes > 0 ? IdmFormat.FormatBytes(j.TotalBytes) : (j.DownloadedBytes > 0 ? IdmFormat.FormatBytes(j.DownloadedBytes) : "Chưa rõ");
                string statusStr = IdmFormat.TranslateStatus(j.Status, j.Progress, j.Error);
                string etaStr = IdmFormat.FormatEta(j.EtaSeconds, j.HasEta, j.Status);
                string speedStr = IdmFormat.IsActiveStatus(j.Status) ? IdmFormat.FormatSpeed(j.CurrentSpeedBps, false) : "";
                string lastTry = !string.IsNullOrEmpty(j.LastTryTime) ? j.LastTryTime : DateTime.Now.ToString("dd/MM/yyyy HH:mm");
                string desc = BuildDescription(j);

                SetCellIfChanged(row.Cells[0], checkedJobIds.Contains(j.Id) ? "☑" : "☐");
                SetCellIfChanged(row.Cells[1], j.FileName);
                SetCellIfChanged(row.Cells[2], queueType);
                SetCellIfChanged(row.Cells[3], sizeStr);
                SetCellIfChanged(row.Cells[4], statusStr);
                SetCellIfChanged(row.Cells[5], etaStr);
                SetCellIfChanged(row.Cells[6], speedStr);
                SetCellIfChanged(row.Cells[7], lastTry);
                SetCellIfChanged(row.Cells[8], desc);

                bool shouldSelect = selectedIds.Contains(j.Id);
                if (row.Selected != shouldSelect) row.Selected = shouldSelect;
                if (shouldSelect) restoredAnySelection = true;
            }

            if (!restoredAnySelection && gridJobs.Rows.Count > 0 && gridJobs.SelectedRows.Count == 0 && checkedJobIds.Count == 0)
            {
                if (!gridJobs.Rows[0].Selected) gridJobs.Rows[0].Selected = true;
            }

            UpdateCheckHeaderGlyph();
            RefreshStatusSummaryText();

            if (firstVisible >= 0 && firstVisible < gridJobs.Rows.Count && gridJobs.FirstDisplayedScrollingRowIndex != firstVisible)
            {
                try { gridJobs.FirstDisplayedScrollingRowIndex = firstVisible; } catch { }
            }
        }

        private static void SetCellIfChanged(DataGridViewCell cell, string value)
        {
            string val = value ?? "";
            if (!string.Equals(cell.Value as string, val, StringComparison.Ordinal))
            {
                cell.Value = val;
            }
        }

        private static string MapCategoryDisplay(string folder)
        {
            if (string.Equals(folder, "Compressed", StringComparison.OrdinalIgnoreCase)) return "Dữ liệu nén";
            if (string.Equals(folder, "Documents", StringComparison.OrdinalIgnoreCase)) return "Tài liệu";
            if (string.Equals(folder, "Music", StringComparison.OrdinalIgnoreCase)) return "Âm nhạc";
            if (string.Equals(folder, "Programs", StringComparison.OrdinalIgnoreCase)) return "Chương trình";
            if (string.Equals(folder, "Video", StringComparison.OrdinalIgnoreCase)) return "Video";
            if (string.Equals(folder, "Firmware_ISO", StringComparison.OrdinalIgnoreCase)) return "Firmware / ISO";
            return "Chính";
        }

        private static string BuildDescription(JobSnapshot j)
        {
            if (!string.IsNullOrEmpty(j.Error)) return j.Error;
            if (!string.IsNullOrEmpty(j.ChecksumStatus) && j.ChecksumStatus != "none")
            {
                if (j.ChecksumStatus == "ok" || j.ChecksumStatus == "verified")
                {
                    return string.Format("{0} Hợp lệ", (j.ChecksumAlgo ?? "SHA").ToUpperInvariant());
                }
                if (j.ChecksumStatus == "verifying") return "Đang kiểm tra mã băm...";
                if (j.ChecksumStatus == "mismatch") return "Cảnh báo: Sai mã băm!";
            }
            if (IdmFormat.IsActiveStatus(j.Status))
            {
                return string.Format("{0} Luồng • {1}", j.MaxConnections, j.AcceptRanges ? "Hỗ trợ Resume" : "1 Luồng");
            }
            return j.Url;
        }

        private JobSnapshot GetSelectedJob()
        {
            if (gridJobs.SelectedRows.Count > 0) return gridJobs.SelectedRows[0].Tag as JobSnapshot;
            List<JobSnapshot> targets = GetTargetJobs();
            return targets.Count > 0 ? targets[0] : null;
        }

        private List<JobSnapshot> GetTargetJobs()
        {
            List<JobSnapshot> list = new List<JobSnapshot>();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            if (checkedJobIds.Count > 0)
            {
                for (int i = 0; i < gridJobs.Rows.Count; i++)
                {
                    JobSnapshot j = gridJobs.Rows[i].Tag as JobSnapshot;
                    if (j != null && checkedJobIds.Contains(j.Id) && seen.Add(j.Id))
                    {
                        list.Add(j);
                    }
                }
            }
            if (list.Count == 0 && gridJobs.SelectedRows.Count > 0)
            {
                for (int i = 0; i < gridJobs.SelectedRows.Count; i++)
                {
                    JobSnapshot j = gridJobs.SelectedRows[i].Tag as JobSnapshot;
                    if (j != null && seen.Add(j.Id))
                    {
                        list.Add(j);
                    }
                }
            }
            return list;
        }

        private void HandleRowDoubleClick(int rowIndex)
        {
            if (rowIndex < 0 || rowIndex >= gridJobs.Rows.Count) return;
            JobSnapshot job = gridJobs.Rows[rowIndex].Tag as JobSnapshot;
            if (job == null) return;

            if (string.Equals(job.Status, "completed", StringComparison.OrdinalIgnoreCase))
            {
                TrayAgentContext.OpenFolderSelectFile(job.FilePath, job.SaveDir);
            }
            else if (IdmFormat.IsActiveStatus(job.Status))
            {
                agent.OpenProgressForm(job.Id, job.FileName, job.Url, job.MaxConnections);
            }
            else
            {
                ResumeJobAndOpenProgress(job);
            }
        }

        private void OpenSelectedProgress()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) return;
            agent.OpenProgressForm(job.Id, job.FileName, job.Url, job.MaxConnections);
        }

        private void OpenSelectedFolder()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) { TrayAgentContext.OpenDownloadsFolder(); return; }
            TrayAgentContext.OpenFolderSelectFile(job.FilePath, job.SaveDir);
        }

        private void OpenSelectedFile()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) return;
            if (!string.IsNullOrEmpty(job.FilePath) && File.Exists(job.FilePath))
            {
                if (TrayAgentContext.IsDangerousFile(job.FilePath))
                {
                    TrayAgentContext.OpenFolderSelectFile(job.FilePath, job.SaveDir);
                    agent.ShowBalloon(
                        "Duytai — Bảo vệ tệp thực thi",
                        "Đã mở thư mục và chọn sẵn \"" + Path.GetFileName(job.FilePath) + "\" thay vì chạy trực tiếp để bảo vệ an toàn máy tính.",
                        ToolTipIcon.Info);
                    return;
                }
                try { Process.Start(new ProcessStartInfo { FileName = job.FilePath, UseShellExecute = true }); } catch { }
            }
            else
            {
                TrayAgentContext.OpenFolderSelectFile(job.FilePath, job.SaveDir);
            }
        }

        private void ResumeSelectedJob()
        {
            List<JobSnapshot> targets = GetTargetJobs();
            if (targets.Count == 0) return;
            if (targets.Count == 1)
            {
                JobSnapshot job = targets[0];
                if (string.Equals(job.Status, "completed", StringComparison.OrdinalIgnoreCase))
                {
                    TrayAgentContext.OpenFolderSelectFile(job.FilePath, job.SaveDir);
                    return;
                }
                ResumeJobAndOpenProgress(job);
                return;
            }
            ThreadPool.QueueUserWorkItem(delegate
            {
                for (int i = 0; i < targets.Count; i++)
                {
                    if (!string.Equals(targets[i].Status, "completed", StringComparison.OrdinalIgnoreCase))
                    {
                        try { TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(targets[i].Id) + "/resume", "{}", 2500); } catch { }
                    }
                }
                TriggerImmediateRefresh();
            });
        }

        private void ResumeJobAndOpenProgress(JobSnapshot job)
        {
            agent.OpenProgressForm(job.Id, job.FileName, job.Url, job.MaxConnections);
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(job.Id) + "/resume", "{}", 3000);
                }
                catch { }
                TriggerImmediateRefresh();
            });
        }

        private void RestartSelectedJob()
        {
            List<JobSnapshot> targets = GetTargetJobs();
            if (targets.Count == 0) return;

            bool hasProgress = false;
            for (int i = 0; i < targets.Count; i++)
            {
                if (targets[i].DownloadedBytes > 0) { hasProgress = true; break; }
            }
            if (hasProgress)
            {
                string msg = targets.Count == 1
                    ? string.Format("Xóa dữ liệu cũ của \"{0}\" và tải lại từ đầu (0 bytes)?", targets[0].FileName)
                    : string.Format("Xóa dữ liệu cũ của {0} mục đã chọn và tải lại từ đầu (0 bytes)?", targets.Count);
                if (MessageBox.Show(this, msg, "Xác nhận tải lại từ đầu — Duytai", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
                {
                    return;
                }
            }

            if (targets.Count == 1)
            {
                agent.OpenProgressForm(targets[0].Id, targets[0].FileName, targets[0].Url, targets[0].MaxConnections);
            }
            ThreadPool.QueueUserWorkItem(delegate
            {
                string firstError = null;
                for (int i = 0; i < targets.Count; i++)
                {
                    try
                    {
                        TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(targets[i].Id) + "/restart", "{}", 4000);
                    }
                    catch (Exception ex)
                    {
                        if (firstError == null) firstError = TrayAgentContext.ExtractHttpError(ex);
                    }
                }
                TriggerImmediateRefresh();
                if (!string.IsNullOrEmpty(firstError) && !IsDisposed)
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (!IsDisposed)
                        {
                            MessageBox.Show(this, firstError, "Không thể tải lại từ đầu — Duytai", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }
                    }));
                }
            });
        }

        private void PauseSelectedJob()
        {
            List<JobSnapshot> targets = GetTargetJobs();
            if (targets.Count == 0) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                for (int i = 0; i < targets.Count; i++)
                {
                    try
                    {
                        TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(targets[i].Id) + "/pause", "{}", 3000);
                    }
                    catch { }
                }
                TriggerImmediateRefresh();
            });
        }

        private void PromptDeleteSelectedJobs()
        {
            List<JobSnapshot> targets = GetTargetJobs();
            if (targets.Count == 0)
            {
                MessageBox.Show(this, "Vui lòng chọn hoặc tích (☑) ít nhất 1 mục trong danh sách để xóa.", "Xóa mục tải xuống — Duytai", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            using (Form dlg = new Form())
            {
                dlg.Text = "Tùy chọn Xóa tệp — Duytai 64-Bit";
                dlg.ClientSize = new Size(520, 228);
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.BackColor = Color.White;
                dlg.Font = new Font("Segoe UI", 9.25f, FontStyle.Regular);
                dlg.TopMost = true;
                try { dlg.Icon = agent.SharedIcon; } catch { }

                string summaryText = targets.Count == 1
                    ? string.Format("Mục đang chọn: {0}", targets[0].FileName)
                    : string.Format("Đang chọn: {0} mục tải xuống ({1}, ...)", targets.Count, targets[0].FileName);

                Label lblTitle = new Label
                {
                    Text = "Chọn chế độ xóa cho mục đã chọn:",
                    Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                    ForeColor = Color.FromArgb(15, 23, 42),
                    Location = new Point(20, 16),
                    Size = new Size(480, 22)
                };

                Label lblSub = new Label
                {
                    Text = summaryText,
                    Font = new Font("Segoe UI", 9f, FontStyle.Regular),
                    ForeColor = Color.FromArgb(71, 85, 105),
                    Location = new Point(20, 42),
                    Size = new Size(480, 22),
                    AutoEllipsis = true
                };

                int choice = 0; // 0 = cancel, 1 = list only, 2 = recycle bin

                Button btnListOnly = new Button
                {
                    Text = "📋  1. Chỉ xóa khỏi danh sách Duytai (Giữ nguyên tệp trên máy)",
                    Location = new Point(20, 74),
                    Size = new Size(480, 42),
                    FlatStyle = FlatStyle.Flat,
                    BackColor = Color.FromArgb(2, 132, 199),
                    ForeColor = Color.White,
                    Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                    TextAlign = ContentAlignment.MiddleLeft,
                    Padding = new Padding(12, 0, 0, 0),
                    Cursor = Cursors.Hand
                };
                btnListOnly.FlatAppearance.BorderSize = 0;
                btnListOnly.Click += delegate { choice = 1; dlg.Close(); };

                Button btnTrash = new Button
                {
                    Text = "🗑️  2. Xóa khỏi Duytai & Cho thẳng tệp vào Thùng rác (Recycle Bin)",
                    Location = new Point(20, 124),
                    Size = new Size(480, 42),
                    FlatStyle = FlatStyle.Flat,
                    BackColor = Color.FromArgb(220, 38, 38),
                    ForeColor = Color.White,
                    Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                    TextAlign = ContentAlignment.MiddleLeft,
                    Padding = new Padding(12, 0, 0, 0),
                    Cursor = Cursors.Hand
                };
                btnTrash.FlatAppearance.BorderSize = 0;
                btnTrash.Click += delegate { choice = 2; dlg.Close(); };

                Button btnCancel = new Button
                {
                    Text = "Hủy bỏ",
                    Location = new Point(400, 178),
                    Size = new Size(100, 34),
                    UseVisualStyleBackColor = true,
                    Cursor = Cursors.Hand
                };
                btnCancel.Click += delegate { choice = 0; dlg.Close(); };

                dlg.Controls.AddRange(new Control[] { lblTitle, lblSub, btnListOnly, btnTrash, btnCancel });
                dlg.AcceptButton = btnListOnly;
                dlg.CancelButton = btnCancel;
                dlg.ShowDialog(this);

                if (choice == 1)
                {
                    ExecuteDeleteJobs(targets, false);
                }
                else if (choice == 2)
                {
                    ExecuteDeleteJobs(targets, true);
                }
            }
        }

        private void DeleteSelectedJob(bool deleteFile)
        {
            List<JobSnapshot> targets = GetTargetJobs();
            if (targets.Count == 0) return;

            if (deleteFile)
            {
                string msg = targets.Count == 1
                    ? string.Format("Xóa \"{0}\" khỏi Duytai và chuyển tệp vào Thùng rác (Recycle Bin)?", targets[0].FileName)
                    : string.Format("Xóa {0} mục đã chọn khỏi Duytai và chuyển toàn bộ tệp vào Thùng rác (Recycle Bin)?", targets.Count);
                if (MessageBox.Show(this, msg, "Xác nhận chuyển vào Thùng rác — Duytai", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
                {
                    return;
                }
            }

            ExecuteDeleteJobs(targets, deleteFile);
        }

        private void ExecuteDeleteJobs(List<JobSnapshot> targets, bool deleteFile)
        {
            if (targets == null || targets.Count == 0) return;
            List<string> ids = new List<string>(targets.Count);
            for (int i = 0; i < targets.Count; i++)
            {
                string id = targets[i].Id;
                ids.Add(id);
                checkedJobIds.Remove(id);
                pendingDeleteIds.Add(id);
            }
            RenderJobsGrid(lastJobs);

            ThreadPool.QueueUserWorkItem(delegate
            {
                string deleteErr = null;
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> payload = new Dictionary<string, object>();
                    payload["ids"] = ids.ToArray();
                    payload["deleteFile"] = deleteFile;
                    payload["moveToTrash"] = true;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/batch-delete", js.Serialize(payload), 15000);
                }
                catch (Exception ex)
                {
                    deleteErr = TrayAgentContext.ExtractHttpError(ex);
                }
                finally
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        for (int i = 0; i < ids.Count; i++) pendingDeleteIds.Remove(ids[i]);
                        TriggerImmediateRefresh();
                        if (!string.IsNullOrEmpty(deleteErr) && !IsDisposed)
                        {
                            MessageBox.Show(this, "Lỗi khi xóa mục tải xuống: " + deleteErr, "Duytai", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }
                    }));
                }
            });
        }

        private void ClearCompletedJobs()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/clear-completed", "{}", 3000);
                }
                catch { }
                TriggerImmediateRefresh();
            });
        }

        private void StartAllQueuedJobs()
        {
            List<JobSnapshot> snapshot = new List<JobSnapshot>(lastJobs);
            ThreadPool.QueueUserWorkItem(delegate
            {
                for (int i = 0; i < snapshot.Count; i++)
                {
                    string st = (snapshot[i].Status ?? "").ToLowerInvariant();
                    if (st == "paused" || st == "queued" || st == "error")
                    {
                        try
                        {
                            TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(snapshot[i].Id) + "/resume", "{}", 2500);
                        }
                        catch { }
                    }
                }
                TriggerImmediateRefresh();
            });
        }

        private void SetGlobalSpeedLimit(long bps)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["bps"] = bps;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/limit", js.Serialize(p), 2500);
                }
                catch { }
                TriggerImmediateRefresh();
            });
        }

        private void OpenOptionsDialog()
        {
            OptionsForm dlg = new OptionsForm(agent, lastGlobalLimitBps);
            dlg.TopMost = true;
            dlg.FormClosed += delegate
            {
                UpdateCaptureStatusLabel();
                TriggerImmediateRefresh();
            };
            dlg.Show();
            dlg.Activate();
        }

        private void OpenBatchDialog()
        {
            BatchSchedulerForm dlg = new BatchSchedulerForm(agent);
            dlg.TopMost = true;
            dlg.FormClosed += delegate
            {
                TriggerImmediateRefresh();
            };
            dlg.Show();
            dlg.Activate();
        }

        private void OpenRefreshUrlSelected()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) return;
            RefreshUrlForm dlg = new RefreshUrlForm(agent, job);
            dlg.TopMost = true;
            dlg.FormClosed += delegate { TriggerImmediateRefresh(); };
            dlg.Show();
            dlg.Activate();
        }

        private void OpenZipPreviewSelected()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) return;
            ZipPreviewForm dlg = new ZipPreviewForm(agent, job.Id, job.Url, job.FileName);
            dlg.TopMost = true;
            dlg.Show();
            dlg.Activate();
        }

        private void ScanAntivirusSelected()
        {
            JobSnapshot job = GetSelectedJob();
            if (job == null) return;
            agent.ShowBalloon("Duytai — Quét Virus & SHA-256", "Đang quét Windows Defender & tính SHA-256 cho: " + job.FileName, ToolTipIcon.Info);
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string json = TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(job.Id) + "/antivirus-scan", "{}", 25000);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                    string detail = "Hoàn tất xác thực SHA-256 & Windows Defender.";
                    if (d != null)
                    {
                        object avObj;
                        if (d.TryGetValue("antivirus", out avObj))
                        {
                            Dictionary<string, object> av = avObj as Dictionary<string, object>;
                            if (av != null) detail = TrayAgentContext.GetDictString(av, "detail") ?? detail;
                        }
                    }
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        agent.ShowBalloon("Duytai — Kết quả Bảo mật", job.FileName + ": " + detail, ToolTipIcon.Info);
                        TriggerImmediateRefresh();
                    }));
                }
                catch (Exception ex)
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        agent.ShowBalloon("Duytai — Quét Bảo mật", "Không thể quét tệp: " + ex.Message, ToolTipIcon.Warning);
                    }));
                }
            });
        }

        private bool isDarkMode = false;
        private void ToggleDarkTheme()
        {
            isDarkMode = !isDarkMode;
            Color bg = isDarkMode ? Color.FromArgb(15, 23, 42) : Color.White;
            Color fg = isDarkMode ? Color.FromArgb(241, 245, 249) : Color.FromArgb(15, 23, 42);
            Color hdrBg = isDarkMode ? Color.FromArgb(30, 41, 59) : Color.FromArgb(248, 249, 251);
            Color gridLine = isDarkMode ? Color.FromArgb(51, 65, 85) : Color.FromArgb(234, 234, 234);

            BackColor = bg;
            toolbar.IsDarkMode = isDarkMode;
            toolbar.BackColor = hdrBg;
            toolbar.Invalidate();
            menuStrip.BackColor = hdrBg;
            menuStrip.ForeColor = fg;
            foreach (ToolStripItem item in menuStrip.Items)
            {
                item.ForeColor = fg;
            }
            treeCategories.BackColor = bg;
            treeCategories.ForeColor = fg;
            gridJobs.BackgroundColor = bg;
            gridJobs.GridColor = gridLine;
            gridJobs.DefaultCellStyle.BackColor = bg;
            gridJobs.DefaultCellStyle.ForeColor = fg;
            gridJobs.ColumnHeadersDefaultCellStyle.BackColor = hdrBg;
            gridJobs.ColumnHeadersDefaultCellStyle.ForeColor = fg;
            statusStrip.BackColor = hdrBg;
            lblStatusSummary.ForeColor = fg;
            lblStatusCapture.ForeColor = fg;
            Invalidate(true);
        }

        private const string DuytaiExtensionId = "knpgakkbngbpcijjehpjflnflccdlaon";

        private static List<string> DetectBrowsersWithExtensionStatus(out bool anyHasExtension)
        {
            anyHasExtension = false;
            List<string> installed = new List<string>();
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);

            string[,] roots = new string[,]
            {
                { "Chrome", Path.Combine(local, @"Google\Chrome\User Data") },
                { "Edge", Path.Combine(local, @"Microsoft\Edge\User Data") },
                { "CocCoc", Path.Combine(local, @"CocCoc\Browser\User Data") },
                { "Brave", Path.Combine(local, @"BraveSoftware\Brave-Browser\User Data") },
                { "Opera", Path.Combine(roaming, @"Opera Software\Opera Stable") }
            };

            for (int i = 0; i < roots.GetLength(0); i++)
            {
                string name = roots[i, 0];
                string rootDir = roots[i, 1];
                if (!Directory.Exists(rootDir)) continue;
                installed.Add(name);

                try
                {
                    List<string> profileDirs = new List<string>();
                    if (name == "Opera")
                    {
                        profileDirs.Add(rootDir);
                    }
                    else
                    {
                        string def = Path.Combine(rootDir, "Default");
                        if (Directory.Exists(def)) profileDirs.Add(def);
                        string[] subs = Directory.GetDirectories(rootDir, "Profile *");
                        for (int k = 0; k < subs.Length; k++) profileDirs.Add(subs[k]);
                    }

                    for (int p = 0; p < profileDirs.Count && !anyHasExtension; p++)
                    {
                        string[] prefFiles = new string[]
                        {
                            Path.Combine(profileDirs[p], "Secure Preferences"),
                            Path.Combine(profileDirs[p], "Preferences")
                        };
                        for (int f = 0; f < prefFiles.Length; f++)
                        {
                            if (!File.Exists(prefFiles[f])) continue;
                            string content = File.ReadAllText(prefFiles[f], Encoding.UTF8);
                            if (content.IndexOf(DuytaiExtensionId, StringComparison.OrdinalIgnoreCase) >= 0 ||
                                content.IndexOf("Duytai Integration Module", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                anyHasExtension = true;
                                break;
                            }
                        }
                    }
                }
                catch { }
            }
            return installed;
        }

        private void OpenBrowserExtensionInstaller()
        {
            try
            {
                string extDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "extension");
                if (!Directory.Exists(extDir))
                {
                    extDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        @"Programs\Duytai\extension");
                }
                if (Directory.Exists(extDir))
                {
                    try { Clipboard.SetText(extDir); } catch { }
                    try { Process.Start("explorer.exe", "\"" + extDir + "\""); } catch { }
                }

                bool extInstalled;
                List<string> detected = DetectBrowsersWithExtensionStatus(out extInstalled);
                string browsersLabel = detected.Count > 0 ? string.Join(", ", detected.ToArray()) : "Chrome / Edge";

                string chromeExe = @"C:\Program Files\Google\Chrome\Application\chrome.exe";
                if (!File.Exists(chromeExe)) chromeExe = @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe";
                if (File.Exists(chromeExe))
                {
                    try { Process.Start(chromeExe, "chrome://extensions/"); } catch { }
                }
                else
                {
                    try { Process.Start("msedge.exe", "edge://extensions/"); } catch { }
                }

                MessageBox.Show(
                    this,
                    "Trình duyệt phát hiện trên máy: " + browsersLabel + "\n" +
                    "Trạng thái Native Messaging Host (Chrome/Edge/Cốc Cốc/Brave/Firefox): ĐÃ TỰ ĐỘNG ĐĂNG KÝ.\n" +
                    "Extension ID cố định: " + DuytaiExtensionId + "\n\n" +
                    "Đường dẫn Extension Duytai v" + Application.ProductVersion + " đã được copy vào Clipboard:\n" + extDir + "\n\n" +
                    "Google Chrome / Edge khóa không cho phần mềm tự sửa Secure Preferences để tự cài file unpacked nếu chưa qua Store.\n" +
                    "Chỉ cần làm đúng 1 lần (3 giây) trên trình duyệt:\n" +
                    "1. Ở tab Tiện ích mở rộng vừa mở, bật \"Developer mode\" (Chế độ nhà phát triển).\n" +
                    "2. Tắt bớt \"IDM Integration Module\" cũ để không bị hiện dòng \"Đã hủy\".\n" +
                    "3. Bấm \"Load unpacked\" (Tải tiện ích đã giải nén) -> Dán (Ctrl+V) đường dẫn -> Select Folder.\n\n" +
                    "Ngoài ra Duytai vẫn đang tự động bắt ngầm across mọi Profile của Chrome, Edge, Cốc Cốc, Brave & Opera!",
                    "Cài Duytai Browser Extension (v" + Application.ProductVersion + " — Đa Trình Duyệt)",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "Không mở được hướng dẫn Extension: " + ex.Message, "Duytai", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (syncTimer != null) { syncTimer.Stop(); syncTimer.Dispose(); } } catch { }
                try { if (treeImages != null) treeImages.Dispose(); } catch { }
                try { if (rowContextMenu != null) rowContextMenu.Dispose(); } catch { }
                try { if (quickTestMenu != null) quickTestMenu.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class SegmentBarPanel : Panel
    {
        private List<SegmentSnapshot> segments = new List<SegmentSnapshot>();
        private long totalBytes = 0;

        public SegmentBarPanel()
        {
            DoubleBuffered = true;
            BackColor = Color.FromArgb(229, 231, 235);
            Height = 22;
        }

        public void UpdateSegments(List<SegmentSnapshot> segs, long total)
        {
            segments = segs ?? new List<SegmentSnapshot>();
            totalBytes = total;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            int w = Width - 2;
            int h = Height - 2;

            using (SolidBrush bg = new SolidBrush(Color.FromArgb(236, 240, 245)))
            using (SolidBrush activeBrush = new SolidBrush(Color.FromArgb(14, 165, 233)))
            using (SolidBrush idleBrush = new SolidBrush(Color.FromArgb(0, 120, 215)))
            using (Pen div = new Pen(Color.FromArgb(120, 255, 255, 255), 1f))
            using (Pen border = new Pen(Color.FromArgb(180, 188, 200), 1f))
            {
                g.FillRectangle(bg, 1, 1, w, h);

                if (segments != null && segments.Count > 0)
                {
                    int n = segments.Count;
                    for (int i = 0; i < n; i++)
                    {
                        SegmentSnapshot s = segments[i];
                        float x0 = 1f + (float)(w * (double)i / n);
                        float x1 = 1f + (float)(w * (double)(i + 1) / n);
                        float segW = Math.Max(1f, x1 - x0);

                        double ratio = 0;
                        if (s.Status == "completed")
                        {
                            ratio = 1.0;
                        }
                        else if (s.End >= s.Start && s.End > 0)
                        {
                            long len = Math.Max(1L, s.End - s.Start + 1);
                            ratio = Math.Min(1.0, Math.Max(0.0, (double)(s.Current - s.Start) / len));
                        }
                        else if (totalBytes > 0)
                        {
                            ratio = Math.Min(1.0, Math.Max(0.0, s.Progress / 100.0));
                        }

                        if (ratio > 0)
                        {
                            float fillW = (float)(segW * ratio);
                            SolidBrush sb = (s.Status == "downloading") ? activeBrush : idleBrush;
                            g.FillRectangle(sb, x0, 1f, Math.Max(1f, fillW), h);
                        }

                        if (n <= 128 && i > 0)
                        {
                            g.DrawLine(div, x0, 1f, x0, h + 1f);
                        }
                    }
                }

                g.DrawRectangle(border, 0, 0, Width - 1, Height - 1);
            }
        }
    }

    internal sealed class IdmProgressForm : Form
    {
        private readonly TrayAgentContext agent;
        private readonly string jobId;
        private readonly System.Windows.Forms.Timer pollTimer;
        private int pollBusyFlag = 0;
        private bool completionHandled = false;

        private TabControl tabs;
        private Label lblUrlVal;
        private Label lblStatusVal;
        private Label lblTotalSizeVal;
        private Label lblDownloadedVal;
        private Label lblSpeedVal;
        private Label lblEtaVal;
        private Label lblResumeVal;
        private ProgressBar progressBar;
        private Button btnPauseResume;
        private Button btnRestartJob;
        private Button btnCancelJob;
        private Button btnOpenFolder;
        private Button btnHide;

        private CheckBox chkJobLimit;
        private NumericUpDown numJobLimitKb;
        private Button btnApplyLimit;

        private CheckBox chkDoneOpenFolder;
        private CheckBox chkDoneCloseWindow;
        private CheckBox chkDoneNotify;

        private SegmentBarPanel segmentBar;
        private DoubleBufferedListView listSegments;

        private string currentStatus = "resolving";
        private string currentFilePath = "";
        private string currentSaveDir = "";
        private string lastSegBarSig = "";
        private int pauseResumeBusy = 0;

        public IdmProgressForm(TrayAgentContext ownerAgent, string id, string initialFileName, string initialUrl, int threads)
        {
            agent = ownerAgent;
            jobId = id;
            InitializeUi(initialFileName, initialUrl, threads);

            pollTimer = new System.Windows.Forms.Timer();
            pollTimer.Interval = 700;
            pollTimer.Tick += delegate { PollJobOnce(); };
            pollTimer.Start();
            PollJobOnce();
        }

        private void InitializeUi(string initialFileName, string initialUrl, int threads)
        {
            string fn = string.IsNullOrEmpty(initialFileName) ? "Đang tải..." : initialFileName;
            Text = string.Format("0,00% của {0} — Duytai ({1} Luồng)", fn, threads > 0 ? threads : 64);
            ClientSize = new Size(620, 470);
            MinimumSize = new Size(560, 420);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(245, 246, 248);
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            tabs = new TabControl();
            tabs.Location = new Point(10, 10);
            tabs.Size = new Size(600, 232);
            tabs.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            // Tab 1: Trạng thái tải xuống
            TabPage tabStatus = new TabPage("Trạng thái tải xuống");
            tabStatus.BackColor = Color.White;

            lblUrlVal = new Label();
            lblUrlVal.Location = new Point(12, 10);
            lblUrlVal.Size = new Size(570, 18);
            lblUrlVal.AutoEllipsis = true;
            lblUrlVal.ForeColor = Color.FromArgb(30, 64, 175);
            lblUrlVal.Text = initialUrl ?? "";

            int lx = 14, vx = 145, y = 35, dy = 21;
            tabStatus.Controls.Add(lblUrlVal);
            tabStatus.Controls.Add(MakeStaticLabel("Trạng thái", lx, y));
            lblStatusVal = MakeValueLabel("Đang kết nối máy chủ...", vx, y, Color.FromArgb(0, 102, 204), true);
            tabStatus.Controls.Add(lblStatusVal);
            y += dy;

            tabStatus.Controls.Add(MakeStaticLabel("Kích thước tệp", lx, y));
            lblTotalSizeVal = MakeValueLabel("Đang tính toán...", vx, y, Color.Black, false);
            tabStatus.Controls.Add(lblTotalSizeVal);
            y += dy;

            tabStatus.Controls.Add(MakeStaticLabel("Đã tải được", lx, y));
            lblDownloadedVal = MakeValueLabel("0 B (0,00%)", vx, y, Color.Black, false);
            tabStatus.Controls.Add(lblDownloadedVal);
            y += dy;

            tabStatus.Controls.Add(MakeStaticLabel("Tốc độ truyền", lx, y));
            lblSpeedVal = MakeValueLabel("0 KB/sec", vx, y, Color.FromArgb(5, 150, 105), true);
            tabStatus.Controls.Add(lblSpeedVal);
            y += dy;

            tabStatus.Controls.Add(MakeStaticLabel("Thời gian còn lại", lx, y));
            lblEtaVal = MakeValueLabel("Đang ước tính...", vx, y, Color.Black, false);
            tabStatus.Controls.Add(lblEtaVal);
            y += dy;

            tabStatus.Controls.Add(MakeStaticLabel("Khả năng tải tiếp", lx, y));
            lblResumeVal = MakeValueLabel("Có", vx, y, Color.Black, false);
            tabStatus.Controls.Add(lblResumeVal);

            progressBar = new ProgressBar();
            progressBar.Location = new Point(14, 165);
            progressBar.Size = new Size(346, 22);
            progressBar.Maximum = 1000;
            progressBar.Style = ProgressBarStyle.Continuous;
            tabStatus.Controls.Add(progressBar);

            btnRestartJob = MakeActionBtn("Tải lại từ đầu", 370, 101, 216);
            btnRestartJob.Padding = new Padding(0);
            btnRestartJob.Click += delegate { RestartThisJob(); };

            btnPauseResume = MakeActionBtn("Tạm dừng", 370, 163, 118);
            btnPauseResume.Padding = new Padding(0);
            btnPauseResume.Click += delegate { TogglePauseResume(); };

            btnCancelJob = MakeActionBtn("Hủy bỏ", 494, 163, 92);
            btnCancelJob.Click += delegate { CancelOrClose(); };

            btnOpenFolder = MakeActionBtn("Mở thư mục", 370, 132, 118);
            btnOpenFolder.Padding = new Padding(0);
            btnOpenFolder.Click += delegate { TrayAgentContext.OpenFolderSelectFile(currentFilePath, currentSaveDir); };

            btnHide = MakeActionBtn("Ẩn", 494, 132, 92);
            btnHide.Click += delegate { Close(); };

            tabStatus.Controls.Add(btnRestartJob);
            tabStatus.Controls.Add(btnPauseResume);
            tabStatus.Controls.Add(btnCancelJob);
            tabStatus.Controls.Add(btnOpenFolder);
            tabStatus.Controls.Add(btnHide);

            // Tab 2: Giới hạn tốc độ
            TabPage tabLimit = new TabPage("Giới hạn tốc độ");
            tabLimit.BackColor = Color.White;

            chkJobLimit = new CheckBox();
            chkJobLimit.Text = "Sử dụng giới hạn tốc độ tải xuống cho tác vụ này";
            chkJobLimit.Location = new Point(18, 22);
            chkJobLimit.AutoSize = true;

            Label lblLimitUnit = new Label();
            lblLimitUnit.Text = "Tốc độ tối đa (KB/s):";
            lblLimitUnit.Location = new Point(18, 58);
            lblLimitUnit.AutoSize = true;

            numJobLimitKb = new NumericUpDown();
            numJobLimitKb.Location = new Point(155, 55);
            numJobLimitKb.Size = new Size(120, 24);
            numJobLimitKb.Minimum = 64;
            numJobLimitKb.Maximum = 1024000;
            numJobLimitKb.Value = 5120;

            btnApplyLimit = MakeActionBtn("Áp dụng", 290, 53, 95);
            btnApplyLimit.Click += delegate { ApplyJobLimit(); };

            tabLimit.Controls.Add(chkJobLimit);
            tabLimit.Controls.Add(lblLimitUnit);
            tabLimit.Controls.Add(numJobLimitKb);
            tabLimit.Controls.Add(btnApplyLimit);

            // Tab 3: Tùy chọn khi hoàn tất
            TabPage tabDone = new TabPage("Tùy chọn khi hoàn tất");
            tabDone.BackColor = Color.White;

            chkDoneOpenFolder = new CheckBox { Text = "Tự động mở thư mục chứa tệp khi tải xong", Location = new Point(18, 22), AutoSize = true };
            chkDoneCloseWindow = new CheckBox { Text = "Đóng cửa sổ tiến trình khi hoàn tất", Location = new Point(18, 52), AutoSize = true };
            chkDoneNotify = new CheckBox { Text = "Hiển thị thông báo hệ thống khi tải xong", Location = new Point(18, 82), AutoSize = true, Checked = true };

            tabDone.Controls.Add(chkDoneOpenFolder);
            tabDone.Controls.Add(chkDoneCloseWindow);
            tabDone.Controls.Add(chkDoneNotify);

            tabs.TabPages.Add(tabStatus);
            tabs.TabPages.Add(tabLimit);
            tabs.TabPages.Add(tabDone);

            // 64-segment visual bar
            segmentBar = new SegmentBarPanel();
            segmentBar.Location = new Point(10, 250);
            segmentBar.Size = new Size(565, 22);
            segmentBar.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            // Segments ListView
            listSegments = new DoubleBufferedListView();
            listSegments.Location = new Point(10, 279);
            listSegments.Size = new Size(565, 181);
            listSegments.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            listSegments.View = View.Details;
            listSegments.FullRowSelect = true;
            listSegments.GridLines = true;
            listSegments.BackColor = Color.White;
            listSegments.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);

            listSegments.Columns.Add("Vị trí #", 68, HorizontalAlignment.Center);
            listSegments.Columns.Add("Đã tải", 165, HorizontalAlignment.Right);
            listSegments.Columns.Add("Trạng thái chi tiết", 308, HorizontalAlignment.Left);

            Controls.Add(tabs);
            Controls.Add(segmentBar);
            Controls.Add(listSegments);
        }

        private static Label MakeStaticLabel(string text, int x, int y)
        {
            return new Label
            {
                Text = text,
                Location = new Point(x, y),
                Size = new Size(125, 18),
                ForeColor = Color.FromArgb(71, 85, 105)
            };
        }

        private static Label MakeValueLabel(string text, int x, int y, Color color, bool bold)
        {
            return new Label
            {
                Text = text,
                Location = new Point(x, y),
                Size = new Size(215, 18),
                ForeColor = color,
                Font = new Font("Segoe UI", 9f, bold ? FontStyle.Bold : FontStyle.Regular)
            };
        }

        private static Button MakeActionBtn(string text, int x, int y, int w)
        {
            return new Button
            {
                Text = text,
                Location = new Point(x, y),
                Size = new Size(w, 26),
                UseVisualStyleBackColor = true
            };
        }

        private void PollJobOnce()
        {
            if (IsDisposed || agent.IsExiting) return;
            if (Interlocked.CompareExchange(ref pollBusyFlag, 1, 0) != 0) return;

            ThreadPool.QueueUserWorkItem(delegate
            {
                JobSnapshot found = null;
                try
                {
                    found = TrayAgentContext.FetchSingleJob(jobId, 1500);
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref pollBusyFlag, 0);
                }

                if (found != null && !IsDisposed)
                {
                    try
                    {
                        agent.RunOnUiThread(new MethodInvoker(delegate
                        {
                            if (!IsDisposed) UpdateUi(found);
                        }));
                    }
                    catch { }
                }
            });
        }

        private static void SetControlTextIfChanged(Control ctrl, string value)
        {
            string next = value ?? "";
            if (!string.Equals(ctrl.Text, next, StringComparison.Ordinal))
            {
                ctrl.Text = next;
            }
        }

        private static string BuildSegmentBarSignature(string status, long totalBytes, long downloadedBytes, List<SegmentSnapshot> segs)
        {
            StringBuilder sb = new StringBuilder(128);
            sb.Append(status).Append('|').Append(totalBytes).Append('|').Append(downloadedBytes / (1024 * 1024)).Append('|');
            if (segs != null)
            {
                sb.Append(segs.Count);
                for (int i = 0; i < segs.Count; i++)
                {
                    SegmentSnapshot s = segs[i];
                    long span = Math.Max(1L, s.End - s.Start + 1);
                    int permille = (int)Math.Min(1000L, Math.Max(0L, (s.Current - s.Start) * 1000L / span));
                    sb.Append(',').Append(s.Status).Append(':').Append(permille);
                }
            }
            return sb.ToString();
        }

        private void UpdateUi(JobSnapshot job)
        {
            currentStatus = (job.Status ?? "").ToLowerInvariant();
            currentFilePath = job.FilePath ?? "";
            currentSaveDir = job.SaveDir ?? "";

            string pctStr = IdmFormat.FormatPercent(job.Progress);
            string nextTitle = (currentStatus == "completed")
                ? string.Format("Hoàn thành 100% — {0}", job.FileName)
                : string.Format("{0} của {1} — Duytai ({2} Luồng)", pctStr, job.FileName, job.MaxConnections);
            SetControlTextIfChanged(this, nextTitle);

            SetControlTextIfChanged(lblUrlVal, job.Url ?? "");

            string nextStatusText;
            Color nextStatusColor;
            if (currentStatus == "downloading")
            {
                nextStatusText = "Đang nhận dữ liệu...";
                nextStatusColor = Color.FromArgb(0, 102, 204);
            }
            else if (currentStatus == "completed")
            {
                nextStatusText = "Hoàn thành tải xuống!";
                nextStatusColor = Color.FromArgb(5, 150, 105);
            }
            else
            {
                nextStatusText = IdmFormat.TranslateStatus(job.Status, job.Progress, job.Error);
                nextStatusColor = currentStatus == "error" ? Color.FromArgb(220, 38, 38) : Color.FromArgb(217, 119, 6);
            }
            SetControlTextIfChanged(lblStatusVal, nextStatusText);
            if (lblStatusVal.ForeColor != nextStatusColor) lblStatusVal.ForeColor = nextStatusColor;

            SetControlTextIfChanged(lblTotalSizeVal, job.TotalBytes > 0 ? IdmFormat.FormatBytes(job.TotalBytes) : "Chưa rõ");
            SetControlTextIfChanged(lblDownloadedVal, string.Format("{0} ({1})", IdmFormat.FormatBytes(job.DownloadedBytes), pctStr));
            SetControlTextIfChanged(lblSpeedVal, IdmFormat.IsActiveStatus(currentStatus)
                ? (job.CurrentSpeedBps > 0 ? IdmFormat.FormatSpeed(job.CurrentSpeedBps, true) : "0 KB/sec")
                : "0 KB/sec");
            SetControlTextIfChanged(lblEtaVal, IdmFormat.FormatEta(job.EtaSeconds, job.HasEta, currentStatus));
            SetControlTextIfChanged(lblResumeVal, job.AcceptRanges ? "Có" : "Không");

            int barVal = (int)Math.Min(1000, Math.Max(0, Math.Round(job.Progress * 10)));
            if (progressBar.Value != barVal) progressBar.Value = barVal;

            if (currentStatus == "completed")
            {
                SetControlTextIfChanged(btnPauseResume, "Mở thư mục");
                SetControlTextIfChanged(btnCancelJob, "Đóng");
            }
            else if (currentStatus == "paused" || currentStatus == "error" || currentStatus == "queued")
            {
                SetControlTextIfChanged(btnPauseResume, "Tải tiếp");
                SetControlTextIfChanged(btnCancelJob, "Hủy bỏ");
            }
            else
            {
                SetControlTextIfChanged(btnPauseResume, "Tạm dừng");
                SetControlTextIfChanged(btnCancelJob, "Hủy bỏ");
            }

            string nextSegBarSig = BuildSegmentBarSignature(currentStatus, job.TotalBytes, job.DownloadedBytes, job.Segments);
            if (!string.Equals(nextSegBarSig, lastSegBarSig, StringComparison.Ordinal))
            {
                lastSegBarSig = nextSegBarSig;
                segmentBar.UpdateSegments(job.Segments, job.TotalBytes);
            }
            UpdateSegmentList(job.Segments);

            if (currentStatus == "completed" && !completionHandled)
            {
                completionHandled = true;
                pollTimer.Stop();
                if (chkDoneNotify.Checked)
                {
                    agent.ShowBalloon("Duytai — Tải hoàn tất", job.FileName, ToolTipIcon.Info);
                }
                if (chkDoneOpenFolder.Checked)
                {
                    TrayAgentContext.OpenFolderSelectFile(currentFilePath, currentSaveDir);
                }
                if (chkDoneCloseWindow.Checked)
                {
                    Close();
                }
            }
        }

        private void UpdateSegmentList(List<SegmentSnapshot> segs)
        {
            if (segs == null) return;
            int n = segs.Count;
            bool countChanged = listSegments.Items.Count != n;
            if (countChanged) listSegments.BeginUpdate();
            try
            {
                while (listSegments.Items.Count > n)
                {
                    listSegments.Items.RemoveAt(listSegments.Items.Count - 1);
                }
                while (listSegments.Items.Count < n)
                {
                    ListViewItem lvi = new ListViewItem("");
                    lvi.SubItems.Add("");
                    lvi.SubItems.Add("");
                    listSegments.Items.Add(lvi);
                }

                for (int i = 0; i < n; i++)
                {
                    SegmentSnapshot s = segs[i];
                    string col0 = (s.Id + 1).ToString();
                    long doneBytes = Math.Max(0, s.Current - s.Start);
                    long totalSegBytes = s.End >= s.Start ? (s.End - s.Start + 1) : 0;
                    string col1 = totalSegBytes > 0
                        ? (IdmFormat.FormatBytes(doneBytes) + " / " + IdmFormat.FormatBytes(totalSegBytes))
                        : IdmFormat.FormatBytes(doneBytes);

                    string col2;
                    if (s.Status == "completed")
                    {
                        col2 = "Hoàn thành";
                    }
                    else if (s.Status == "downloading")
                    {
                        string sp = s.SpeedBps > 0 ? (" (" + IdmFormat.FormatSpeed(s.SpeedBps, false) + ")") : "";
                        string ip = !string.IsNullOrEmpty(s.Ip) ? (" • " + s.Ip) : "";
                        col2 = "Đang nhận dữ liệu..." + sp + ip;
                    }
                    else
                    {
                        col2 = currentStatus == "paused" ? "Đã tạm dừng" : "Đang chờ kết nối...";
                    }

                    ListViewItem item = listSegments.Items[i];
                    if (item.SubItems[0].Text != col0) item.SubItems[0].Text = col0;
                    if (item.SubItems[1].Text != col1) item.SubItems[1].Text = col1;
                    if (item.SubItems[2].Text != col2) item.SubItems[2].Text = col2;
                }
            }
            finally
            {
                if (countChanged) listSegments.EndUpdate();
            }
        }

        private void RestartThisJob()
        {
            if (MessageBox.Show(this,
                "Xóa dữ liệu đã tải của tác vụ này và tải lại từ đầu (0 bytes)?",
                "Xác nhận tải lại từ đầu — Duytai",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }
            completionHandled = false;
            try { pollTimer.Start(); } catch { }
            ThreadPool.QueueUserWorkItem(delegate
            {
                string errMsg = null;
                try
                {
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(jobId) + "/restart", "{}", 4000);
                }
                catch (Exception ex)
                {
                    errMsg = TrayAgentContext.ExtractHttpError(ex);
                }
                PollJobOnce();
                agent.RunOnUiThread(new MethodInvoker(delegate
                {
                    agent.RefreshMainFormNow();
                    if (!string.IsNullOrEmpty(errMsg) && !IsDisposed)
                    {
                        MessageBox.Show(this, errMsg, "Không thể tải lại từ đầu — Duytai", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                }));
            });
        }

        private void TogglePauseResume()
        {
            if (currentStatus == "completed")
            {
                TrayAgentContext.OpenFolderSelectFile(currentFilePath, currentSaveDir);
                return;
            }

            if (Interlocked.CompareExchange(ref pauseResumeBusy, 1, 0) != 0) return;
            string action = (currentStatus == "paused" || currentStatus == "error" || currentStatus == "queued") ? "resume" : "pause";
            try { btnPauseResume.Enabled = false; } catch { }
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(jobId) + "/" + action, "{}", 4000);
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref pauseResumeBusy, 0);
                    try
                    {
                        agent.RunOnUiThread(new MethodInvoker(delegate
                        {
                            if (!IsDisposed && btnPauseResume != null) btnPauseResume.Enabled = true;
                            agent.RefreshMainFormNow();
                        }));
                    }
                    catch { }
                }
                PollJobOnce();
            });
        }

        private void CancelOrClose()
        {
            if (currentStatus == "completed")
            {
                Close();
                return;
            }
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(jobId) + "/pause", "{}", 2500);
                }
                catch { }
            });
            Close();
        }

        private void ApplyJobLimit()
        {
            long bps = chkJobLimit.Checked ? ((long)numJobLimitKb.Value * 1024L) : 0L;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["jobId"] = jobId;
                    p["bps"] = bps;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/limit", js.Serialize(p), 2500);
                }
                catch { }
            });
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (pollTimer != null) { pollTimer.Stop(); pollTimer.Dispose(); } } catch { }
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class DownloadFileInfoForm : Form
    {
        private readonly TrayAgentContext agent;
        private readonly string referrer;
        private readonly Dictionary<string, string> headers;

        private sealed class QualityChoice
        {
            public string Key;
            public string Text;
            public long Bytes;
            public override string ToString() { return Text; }
        }

        private static readonly string[][] PresetQualities = new string[][]
        {
            new string[] { "best", "Tối đa tự động (12K/8K/4K)" },
            new string[] { "12k", "12K Ultra HD (8640p)" },
            new string[] { "8k", "8K Ultra HD (4320p)" },
            new string[] { "4k", "4K Ultra HD (2160p)" },
            new string[] { "2k", "2K QHD (1440p)" },
            new string[] { "1080p", "Full HD (1080p)" },
            new string[] { "720p", "HD (720p)" },
            new string[] { "480p", "SD (480p)" },
            new string[] { "360p", "360p (Tiết kiệm)" },
            new string[] { "audio", "Chỉ Âm thanh (M4A)" }
        };

        private TextBox txtUrl;
        private TextBox txtFileName;
        private Label lblCategoryBadge;
        private TextBox txtSaveDir;
        private ComboBox cmbThreads;
        private Label lblQuality;
        private ComboBox cmbQuality;
        private Label lHint;
        private Label lblStatus;
        private Button btnStart;
        private Button btnLater;
        private Button btnCancel;

        private bool userEditedFileName = false;
        private bool userEditedSaveDir = false;
        private bool probeUpdatedFileName = false;
        private bool programmaticUpdate = false;
        private bool probedHasQualities = false;

        public DownloadFileInfoForm(
            TrayAgentContext ownerAgent,
            string initialUrl,
            string suggestedFileName,
            string initialReferrer,
            Dictionary<string, string> initialHeaders,
            string sourceLabel,
            string preferredQuality = null)
        {
            agent = ownerAgent;
            referrer = initialReferrer;
            headers = initialHeaders;

            InitializeUi(sourceLabel);

            programmaticUpdate = true;
            txtUrl.Text = initialUrl ?? "";
            if (!string.IsNullOrEmpty(suggestedFileName))
            {
                txtFileName.Text = suggestedFileName;
                userEditedFileName = !IdmFormat.IsGenericFileName(suggestedFileName) && IdmFormat.HasRealExtension(suggestedFileName);
            }
            if (!string.IsNullOrEmpty(preferredQuality) && cmbQuality != null)
            {
                for (int qi = 0; qi < cmbQuality.Items.Count; qi++)
                {
                    QualityChoice qc = cmbQuality.Items[qi] as QualityChoice;
                    if (qc != null && string.Equals(qc.Key, preferredQuality, StringComparison.OrdinalIgnoreCase))
                    {
                        cmbQuality.SelectedIndex = qi;
                        break;
                    }
                }
            }
            programmaticUpdate = false;

            RefreshMetadataFromUrl();
            if (string.IsNullOrEmpty(txtUrl.Text))
            {
                try
                {
                    if (Clipboard.ContainsText())
                    {
                        string clip = (Clipboard.GetText() ?? "").Trim();
                        if (clip.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                            clip.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                        {
                            txtUrl.Text = clip;
                            txtUrl.SelectAll();
                        }
                    }
                }
                catch { }
            }
        }

        private void InitializeUi(string sourceLabel)
        {
            Text = "Thông tin tệp tải xuống — Duytai 64-Bit";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            TopMost = true;
            ShowInTaskbar = true;
            AutoScaleMode = AutoScaleMode.Font;
            ClientSize = new Size(656, 392);
            BackColor = Color.White;
            ForeColor = Color.FromArgb(15, 23, 42);
            Font = new Font("Segoe UI", 9.25f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 52;
            header.BackColor = Color.FromArgb(245, 248, 252);
            header.Paint += delegate(object s, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Color.FromArgb(226, 232, 240), 1))
                {
                    pe.Graphics.DrawLine(p, 0, header.Height - 1, header.Width, header.Height - 1);
                }
            };

            Label lblTitle = new Label();
            lblTitle.Text = "Thông tin tệp tải xuống — Duytai 64-Bit";
            lblTitle.Font = new Font("Segoe UI", 11f, FontStyle.Bold);
            lblTitle.ForeColor = Color.FromArgb(0, 120, 215);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(18, 8);

            Label lblSub = new Label();
            lblSub.Text = string.IsNullOrEmpty(sourceLabel) ? "Duytai 64/128-Luồng Engine" : ("Nguồn: " + sourceLabel + " • Duytai Multi-Segment Engine");
            lblSub.Font = new Font("Segoe UI", 8.25f, FontStyle.Regular);
            lblSub.ForeColor = Color.FromArgb(100, 116, 139);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(19, 30);

            header.Controls.Add(lblTitle);
            header.Controls.Add(lblSub);
            Controls.Add(header);

            int labelX = 20;
            int inputX = 148;
            int inputW = 488;
            int y = 68;

            Label lUrl = MakeLabel("URL tải xuống:", labelX, y + 4);
            txtUrl = MakeTextBox(inputX, y, inputW);
            System.Windows.Forms.Timer urlDebounceTimer = new System.Windows.Forms.Timer { Interval = 350 };
            urlDebounceTimer.Tick += delegate
            {
                urlDebounceTimer.Stop();
                if (!IsDisposed && !programmaticUpdate) RefreshMetadataFromUrl();
            };
            Disposed += delegate { try { urlDebounceTimer.Stop(); urlDebounceTimer.Dispose(); } catch { } };
            txtUrl.TextChanged += delegate
            {
                if (!programmaticUpdate)
                {
                    urlDebounceTimer.Stop();
                    urlDebounceTimer.Start();
                }
            };
            Controls.Add(lUrl);
            Controls.Add(txtUrl);

            y += 38;

            Label lFile = MakeLabel("Tên tệp:", labelX, y + 4);
            txtFileName = MakeTextBox(inputX, y, 304);
            txtFileName.TextChanged += delegate
            {
                if (!programmaticUpdate)
                {
                    userEditedFileName = true;
                    UpdateCategoryAndDir(txtUrl.Text, txtFileName.Text);
                }
            };

            Label lCatTitle = MakeLabel("Thể loại:", 462, y + 4);
            lCatTitle.ForeColor = Color.FromArgb(100, 116, 139);

            lblCategoryBadge = new Label();
            lblCategoryBadge.Location = new Point(528, y + 1);
            lblCategoryBadge.Size = new Size(108, 24);
            lblCategoryBadge.TextAlign = ContentAlignment.MiddleCenter;
            lblCategoryBadge.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            lblCategoryBadge.BackColor = Color.FromArgb(30, 64, 175);
            lblCategoryBadge.ForeColor = Color.White;
            lblCategoryBadge.Text = "Tệp tin khác";

            Controls.Add(lFile);
            Controls.Add(txtFileName);
            Controls.Add(lCatTitle);
            Controls.Add(lblCategoryBadge);

            y += 38;

            Label lDir = MakeLabel("Lưu tại thư mục:", labelX, y + 4);
            txtSaveDir = MakeTextBox(inputX, y, 396);
            txtSaveDir.TextChanged += delegate
            {
                if (!programmaticUpdate) userEditedSaveDir = true;
            };

            Button btnBrowse = new Button();
            btnBrowse.Text = "Chọn...";
            btnBrowse.Location = new Point(552, y - 1);
            btnBrowse.Size = new Size(84, 26);
            btnBrowse.UseVisualStyleBackColor = true;
            btnBrowse.Click += delegate
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog())
                {
                    fbd.Description = "Chọn thư mục lưu tệp tải xuống Duytai";
                    if (Directory.Exists(txtSaveDir.Text)) fbd.SelectedPath = txtSaveDir.Text;
                    if (fbd.ShowDialog(this) == DialogResult.OK)
                    {
                        programmaticUpdate = true;
                        txtSaveDir.Text = fbd.SelectedPath;
                        programmaticUpdate = false;
                        userEditedSaveDir = true;
                    }
                }
            };

            Controls.Add(lDir);
            Controls.Add(txtSaveDir);
            Controls.Add(btnBrowse);

            y += 38;

            Label lThreads = MakeLabel("Số luồng tải:", labelX, y + 4);
            cmbThreads = new ComboBox();
            cmbThreads.Location = new Point(inputX, y);
            cmbThreads.Size = new Size(185, 25);
            cmbThreads.DropDownStyle = ComboBoxStyle.DropDownList;
            cmbThreads.Items.Add("128 Luồng (Extreme — mặc định)");
            cmbThreads.Items.Add("64 Luồng (Hyper-Turbo)");
            cmbThreads.SelectedIndex = agent.DefaultThreads == 64 ? 1 : 0;

            lblQuality = MakeLabel("Chất lượng:", 345, y + 4);
            cmbQuality = new ComboBox();
            cmbQuality.Location = new Point(422, y);
            cmbQuality.Size = new Size(214, 25);
            cmbQuality.DropDownStyle = ComboBoxStyle.DropDownList;
            ResetPresetQualities();
            cmbQuality.SelectedIndexChanged += delegate
            {
                if (!programmaticUpdate) OnQualitySelectionChanged();
            };

            Controls.Add(lThreads);
            Controls.Add(cmbThreads);
            Controls.Add(lblQuality);
            Controls.Add(cmbQuality);

            y += 32;

            lHint = new Label();
            lHint.Text = "Tự động kiểm tra SHA-1 / SHA-256 & nối mảnh 0-copy";
            lHint.ForeColor = Color.FromArgb(100, 116, 139);
            lHint.Font = new Font("Segoe UI", 8.25f, FontStyle.Italic);
            lHint.Location = new Point(inputX, y);
            lHint.Size = new Size(inputW, 18);
            Controls.Add(lHint);

            y += 24;

            lblStatus = new Label();
            lblStatus.Location = new Point(labelX, y);
            lblStatus.Size = new Size(616, 36);
            lblStatus.ForeColor = Color.FromArgb(217, 119, 6);
            lblStatus.Font = new Font("Segoe UI", 8.75f, FontStyle.Regular);
            lblStatus.Text = "";
            Controls.Add(lblStatus);

            Panel footer = new Panel();
            footer.Dock = DockStyle.Bottom;
            footer.Height = 64;
            footer.BackColor = Color.FromArgb(245, 248, 252);
            footer.Paint += delegate(object s, PaintEventArgs pe)
            {
                using (Pen p = new Pen(Color.FromArgb(226, 232, 240), 1))
                {
                    pe.Graphics.DrawLine(p, 0, 0, footer.Width, 0);
                }
            };

            btnStart = new Button();
            btnStart.Text = "⚡ Bắt đầu tải ngay";
            btnStart.Location = new Point(20, 14);
            btnStart.Size = new Size(200, 36);
            btnStart.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            btnStart.FlatStyle = FlatStyle.Flat;
            btnStart.FlatAppearance.BorderSize = 0;
            btnStart.BackColor = Color.FromArgb(0, 120, 215);
            btnStart.ForeColor = Color.White;
            btnStart.Cursor = Cursors.Hand;
            btnStart.Click += delegate { SubmitJob(false); };

            btnLater = new Button();
            btnLater.Text = "🕒 Tải sau (Hàng đợi)";
            btnLater.Location = new Point(228, 14);
            btnLater.Size = new Size(170, 36);
            btnLater.Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            btnLater.UseVisualStyleBackColor = true;
            btnLater.Cursor = Cursors.Hand;
            btnLater.Click += delegate { SubmitJob(true); };

            Button btnZipPreview = new Button();
            btnZipPreview.Text = "📦 Xem ZIP";
            btnZipPreview.Location = new Point(406, 14);
            btnZipPreview.Size = new Size(112, 36);
            btnZipPreview.Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            btnZipPreview.UseVisualStyleBackColor = true;
            btnZipPreview.Cursor = Cursors.Hand;
            btnZipPreview.Click += delegate
            {
                string u = (txtUrl.Text ?? "").Trim();
                if (!string.IsNullOrEmpty(u))
                {
                    ZipPreviewForm zp = new ZipPreviewForm(agent, null, u, txtFileName.Text);
                    zp.TopMost = true;
                    zp.Show();
                    zp.Activate();
                }
            };

            btnCancel = new Button();
            btnCancel.Text = "Hủy bỏ";
            btnCancel.Location = new Point(526, 14);
            btnCancel.Size = new Size(110, 36);
            btnCancel.UseVisualStyleBackColor = true;
            btnCancel.Cursor = Cursors.Hand;
            btnCancel.Click += delegate { Close(); };

            footer.Controls.Add(btnStart);
            footer.Controls.Add(btnLater);
            footer.Controls.Add(btnZipPreview);
            footer.Controls.Add(btnCancel);
            Controls.Add(footer);

            AcceptButton = btnStart;
            CancelButton = btnCancel;
        }

        private static Label MakeLabel(string text, int x, int y)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.Location = new Point(x, y);
            lbl.AutoSize = true;
            lbl.ForeColor = Color.FromArgb(51, 65, 85);
            return lbl;
        }

        private static TextBox MakeTextBox(int x, int y, int w)
        {
            TextBox tb = new TextBox();
            tb.Location = new Point(x, y);
            tb.Size = new Size(w, 24);
            tb.BorderStyle = BorderStyle.FixedSingle;
            tb.BackColor = Color.White;
            tb.ForeColor = Color.FromArgb(15, 23, 42);
            return tb;
        }

        private static bool IsVideoPlatformUrl(string url)
        {
            if (string.IsNullOrEmpty(url)) return false;
            return url.IndexOf("youtube.com/watch", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("youtube.com/shorts/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("youtube.com/live/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("youtu.be/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("tiktok.com/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("facebook.com/watch", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("fb.watch/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("vimeo.com/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf("bilibili.com/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   url.IndexOf(".m3u8", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private void ResetPresetQualities()
        {
            probedHasQualities = false;
            string currentKey = GetSelectedQualityKey();
            programmaticUpdate = true;
            cmbQuality.BeginUpdate();
            cmbQuality.Items.Clear();
            int selIdx = 0;
            for (int i = 0; i < PresetQualities.Length; i++)
            {
                QualityChoice q = new QualityChoice();
                q.Key = PresetQualities[i][0];
                q.Text = PresetQualities[i][1];
                q.Bytes = 0;
                cmbQuality.Items.Add(q);
                if (string.Equals(q.Key, currentKey, StringComparison.OrdinalIgnoreCase)) selIdx = i;
            }
            if (cmbQuality.Items.Count > 0) cmbQuality.SelectedIndex = selIdx;
            cmbQuality.EndUpdate();
            programmaticUpdate = false;
        }

        private string GetSelectedQualityKey()
        {
            QualityChoice qc = GetSelectedQualityChoice();
            return qc != null ? qc.Key : "best";
        }

        private QualityChoice GetSelectedQualityChoice()
        {
            if (cmbQuality == null || cmbQuality.SelectedItem == null) return null;
            return cmbQuality.SelectedItem as QualityChoice;
        }

        private void OnQualitySelectionChanged()
        {
            QualityChoice qc = GetSelectedQualityChoice();
            if (qc == null) return;

            string fn = (txtFileName.Text ?? "").Trim();
            if (string.Equals(qc.Key, "audio", StringComparison.OrdinalIgnoreCase))
            {
                if (fn.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
                {
                    programmaticUpdate = true;
                    txtFileName.Text = fn.Substring(0, fn.Length - 4) + ".m4a";
                    programmaticUpdate = false;
                }
            }
            else if (fn.EndsWith(".m4a", StringComparison.OrdinalIgnoreCase))
            {
                programmaticUpdate = true;
                txtFileName.Text = fn.Substring(0, fn.Length - 4) + ".mp4";
                programmaticUpdate = false;
            }

            if (probedHasQualities)
            {
                string sz = qc.Bytes > 0 ? IdmFormat.FormatBytes(qc.Bytes) : "Đa luồng tự động";
                lblStatus.ForeColor = Color.FromArgb(5, 150, 105);
                lblStatus.Text = string.Format("✓ Đã chọn: {0} • Dung lượng ước tính: {1} • 64/128 Luồng YouTube", qc.Text, sz);
            }
        }

        private void UpdateQualityControlState(string url)
        {
            bool isYt = IsVideoPlatformUrl(url);
            cmbQuality.Enabled = isYt;
            lblQuality.ForeColor = isYt ? Color.FromArgb(15, 23, 42) : Color.FromArgb(148, 163, 184);
            if (!isYt)
            {
                ResetPresetQualities();
                programmaticUpdate = true;
                if (cmbQuality.Items.Count > 0) cmbQuality.SelectedIndex = 0;
                programmaticUpdate = false;
            }
        }

        private string lastProbedUrl = "";
        private void RefreshMetadataFromUrl()
        {
            string url = (txtUrl.Text ?? "").Trim();
            if (!userEditedFileName)
            {
                probeUpdatedFileName = false;
                programmaticUpdate = true;
                txtFileName.Text = IdmFormat.GuessFileName(url);
                programmaticUpdate = false;
            }
            UpdateQualityControlState(url);
            UpdateCategoryAndDir(url, txtFileName.Text);

            if ((url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                 url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) &&
                !string.Equals(url, lastProbedUrl, StringComparison.Ordinal))
            {
                lastProbedUrl = url;
                ProbeUrlMetadataAsync(url);
            }
        }

        private void ProbeUrlMetadataAsync(string urlToProbe)
        {
            bool isYt = IsVideoPlatformUrl(urlToProbe);
            lblStatus.ForeColor = Color.FromArgb(0, 102, 204);
            lblStatus.Text = isYt
                ? "Đang dò định dạng YouTube (HD / Full HD / 2K / 4K / 8K / 12K)... Anh vẫn có thể bấm Tải ngay."
                : "Đang thăm dò máy chủ (Kích thước thực & Khả năng Resume 64/128 luồng)...";
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    agent.EnsureServerRunningSync(2500);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["url"] = urlToProbe;
                    if (headers != null && headers.Count > 0) p["headers"] = headers;
                    string respJson = TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/probe", js.Serialize(p), isYt ? 9500 : 5000);
                    Dictionary<string, object> d = js.DeserializeObject(respJson) as Dictionary<string, object>;
                    if (d == null) return;

                    long totalBytes = TrayAgentContext.GetDictLong(d, "totalBytes", 0);
                    bool acceptRanges = TrayAgentContext.GetDictBool(d, "acceptRanges", false);
                    string srvName = TrayAgentContext.GetDictString(d, "fileName") ?? "";
                    string probedFinalUrl = TrayAgentContext.GetDictString(d, "finalUrl") ?? urlToProbe;
                    bool isZip = TrayAgentContext.GetDictBool(d, "isZip", false);
                    string resolverType = TrayAgentContext.GetDictString(d, "resolverType") ?? "";

                    List<QualityChoice> probedChoices = new List<QualityChoice>();
                    object qObj;
                    if (d.TryGetValue("qualities", out qObj))
                    {
                        object[] qArr = qObj as object[];
                        if (qArr != null)
                        {
                            for (int i = 0; i < qArr.Length; i++)
                            {
                                Dictionary<string, object> qd = qArr[i] as Dictionary<string, object>;
                                if (qd == null) continue;
                                string key = TrayAgentContext.GetDictString(qd, "key") ?? "";
                                string lbl = TrayAgentContext.GetDictString(qd, "label") ?? key;
                                long qBytes = TrayAgentContext.GetDictLong(qd, "bytes", 0);
                                bool avail = TrayAgentContext.GetDictBool(qd, "available", false);
                                if (string.IsNullOrEmpty(key)) continue;

                                QualityChoice qc = new QualityChoice();
                                qc.Key = key;
                                qc.Bytes = qBytes;
                                if (avail && qBytes > 0)
                                    qc.Text = string.Format("{0} • {1}", lbl, IdmFormat.FormatBytes(qBytes));
                                else if (avail)
                                    qc.Text = lbl;
                                else
                                    qc.Text = string.Format("{0} (Tự động chọn mức gần nhất)", lbl);
                                probedChoices.Add(qc);
                            }
                        }
                    }

                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        if (!string.Equals((txtUrl.Text ?? "").Trim(), urlToProbe, StringComparison.Ordinal)) return;
                        if (!userEditedFileName && !string.IsNullOrEmpty(srvName) && srvName != "download_file")
                        {
                            programmaticUpdate = true;
                            string targetName = IdmFormat.SanitizeFileName(srvName);
                            if (string.Equals(GetSelectedQualityKey(), "audio", StringComparison.OrdinalIgnoreCase) &&
                                targetName.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
                            {
                                targetName = targetName.Substring(0, targetName.Length - 4) + ".m4a";
                            }
                            txtFileName.Text = targetName;
                            probeUpdatedFileName = true;
                            programmaticUpdate = false;
                            UpdateCategoryAndDir(probedFinalUrl, txtFileName.Text);
                        }

                        if (probedChoices.Count > 0)
                        {
                            string prevKey = GetSelectedQualityKey();
                            programmaticUpdate = true;
                            cmbQuality.BeginUpdate();
                            cmbQuality.Items.Clear();
                            int selIdx = 0;
                            for (int i = 0; i < probedChoices.Count; i++)
                            {
                                cmbQuality.Items.Add(probedChoices[i]);
                                if (string.Equals(probedChoices[i].Key, prevKey, StringComparison.OrdinalIgnoreCase)) selIdx = i;
                            }
                            if (cmbQuality.Items.Count > 0) cmbQuality.SelectedIndex = selIdx;
                            cmbQuality.EndUpdate();
                            probedHasQualities = true;
                            programmaticUpdate = false;
                        }

                        QualityChoice activeChoice = GetSelectedQualityChoice();
                        long displayBytes = (activeChoice != null && activeChoice.Bytes > 0) ? activeChoice.Bytes : totalBytes;
                        string sizeTxt = displayBytes > 0 ? IdmFormat.FormatBytes(displayBytes) : "Luồng động (Stream)";
                        string resumeTxt = string.Equals(resolverType, "youtube", StringComparison.OrdinalIgnoreCase)
                            ? "Đa luồng YouTube 64/128 Luồng"
                            : (acceptRanges ? "Hỗ trợ Resume 64/128 Luồng" : "1 Luồng");
                        string zipTxt = isZip ? " • Có hỗ trợ Xem trước ZIP" : "";
                        lblStatus.ForeColor = Color.FromArgb(5, 150, 105);
                        lblStatus.Text = string.Format("✓ Dung lượng: {0} • {1}{2}", sizeTxt, resumeTxt, zipTxt);
                    }));
                }
                catch
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (!IsDisposed && string.Equals((txtUrl.Text ?? "").Trim(), urlToProbe, StringComparison.Ordinal))
                        {
                            lblStatus.ForeColor = Color.FromArgb(100, 116, 139);
                            lblStatus.Text = "Sẵn sàng tải xuống với mọi định dạng tệp (64/128 Luồng).";
                        }
                    }));
                }
            });
        }

        private void UpdateCategoryAndDir(string url, string fileName)
        {
            CategoryInfo cat = IdmFormat.DetectCategory(url, fileName);
            lblCategoryBadge.Text = cat.DisplayName;
            lblCategoryBadge.BackColor = cat.BadgeColor;

            if (!userEditedSaveDir)
            {
                programmaticUpdate = true;
                txtSaveDir.Text = Path.Combine(TrayAgentContext.GetBaseDownloadDir(), cat.FolderName);
                programmaticUpdate = false;
            }
        }

        private void SubmitJob(bool queueForLater)
        {
            string url = (txtUrl.Text ?? "").Trim();
            if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
                !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                lblStatus.Text = "Vui lòng nhập URL hợp lệ (bắt đầu bằng http:// hoặc https://).";
                txtUrl.Focus();
                return;
            }

            string fileName = IdmFormat.SanitizeFileName((txtFileName.Text ?? "").Trim());
            bool sendExplicitFileName = !string.IsNullOrEmpty(fileName) && (
                userEditedFileName ||
                probeUpdatedFileName ||
                (!IdmFormat.IsGenericFileName(fileName) && IdmFormat.HasRealExtension(fileName))
            );
            bool customSaveDir = userEditedSaveDir;
            string saveDir = (txtSaveDir.Text ?? "").Trim();
            if (string.IsNullOrEmpty(saveDir)) saveDir = TrayAgentContext.GetBaseDownloadDir();

            int threads = cmbThreads.SelectedIndex == 1 ? 128 : 64;
            string qualityKey = GetSelectedQualityKey();

            SetBusy(true, queueForLater ? "Đang thêm vào danh sách chờ..." : "Đang khởi tạo 64/128 luồng tải siêu tốc...");

            ThreadPool.QueueUserWorkItem(delegate
            {
                string errorMsg = null;
                string createdJobId = null;
                string createdFileName = sendExplicitFileName ? fileName : "";
                try
                {
                    agent.EnsureServerRunningSync(4000);
                    if (customSaveDir) Directory.CreateDirectory(saveDir);

                    Dictionary<string, object> payload = new Dictionary<string, object>();
                    payload["url"] = url;
                    if (sendExplicitFileName) payload["fileName"] = fileName;
                    if (customSaveDir)
                    {
                        payload["saveDir"] = saveDir;
                        payload["autoCategory"] = false;
                    }
                    else
                    {
                        payload["autoCategory"] = true;
                    }
                    payload["maxConnections"] = threads;
                    payload["videoQuality"] = qualityKey;
                    if (queueForLater) payload["paused"] = true;

                    Dictionary<string, string> mergedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    if (headers != null)
                    {
                        foreach (KeyValuePair<string, string> kv in headers) mergedHeaders[kv.Key] = kv.Value;
                    }
                    if (!string.IsNullOrEmpty(referrer) && !mergedHeaders.ContainsKey("Referer"))
                    {
                        mergedHeaders["Referer"] = referrer;
                    }
                    if (mergedHeaders.Count > 0) payload["headers"] = mergedHeaders;

                    JavaScriptSerializer js = new JavaScriptSerializer();
                    string bodyJson = js.Serialize(payload);
                    string respJson = TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs", bodyJson, 5000);

                    if (!string.IsNullOrEmpty(respJson))
                    {
                        Dictionary<string, object> respDict = js.DeserializeObject(respJson) as Dictionary<string, object>;
                        createdJobId = TrayAgentContext.GetDictString(respDict, "id");
                        string fn = TrayAgentContext.GetDictString(respDict, "fileName");
                        if (!string.IsNullOrEmpty(fn)) createdFileName = fn;

                        if (queueForLater && !string.IsNullOrEmpty(createdJobId))
                        {
                            string status = TrayAgentContext.GetDictString(respDict, "status") ?? "";
                            if (!string.Equals(status, "paused", StringComparison.OrdinalIgnoreCase))
                            {
                                try
                                {
                                    TrayAgentContext.HttpRequest(
                                        "POST",
                                        Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(createdJobId) + "/pause",
                                        "{}",
                                        3000);
                                }
                                catch { }
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    errorMsg = "Lỗi kết nối Engine (127.0.0.1:17890): " + ex.Message;
                }

                try
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        if (errorMsg != null)
                        {
                            SetBusy(false, errorMsg);
                            lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                            return;
                        }

                        agent.RefreshMainFormNow();
                        if (!queueForLater && !string.IsNullOrEmpty(createdJobId) && agent.AutoShowProgress)
                        {
                            agent.OpenProgressForm(createdJobId, createdFileName, url, threads);
                        }
                        Close();
                    }));
                }
                catch { }
            });
        }

        private void SetBusy(bool busy, string message)
        {
            btnStart.Enabled = !busy;
            btnLater.Enabled = !busy;
            btnCancel.Enabled = !busy;
            lblStatus.ForeColor = Color.FromArgb(217, 119, 6);
            lblStatus.Text = message ?? "";
        }
    }

    internal sealed class OptionsForm : Form
    {
        private readonly TrayAgentContext agent;
        private ComboBox cmbThreads;
        private CheckBox chkClipboard;
        private CheckBox chkBrowser;
        private CheckBox chkAutoProgress;
        private CheckBox chkCatchAllFormats;
        private TextBox txtFileTypes;
        private NumericUpDown numGlobalLimit;

        private readonly long initialGlobalLimitKb;

        public OptionsForm(TrayAgentContext ownerAgent, long currentGlobalLimitBps = 0)
        {
            agent = ownerAgent;
            initialGlobalLimitKb = currentGlobalLimitBps > 0 ? Math.Min(1048576L, Math.Max(0L, currentGlobalLimitBps / 1024L)) : 0L;
            Text = "Tùy chọn & Định dạng tệp — Duytai 64-Bit";
            ClientSize = new Size(540, 415);
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            Label l1 = new Label { Text = "Số luồng tải mặc định:", Location = new Point(20, 20), AutoSize = true };
            cmbThreads = new ComboBox { Location = new Point(195, 16), Size = new Size(320, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            cmbThreads.Items.Add("128 Luồng (Extreme — mặc định)");
            cmbThreads.Items.Add("64 Luồng (Hyper-Turbo)");
            cmbThreads.SelectedIndex = agent.DefaultThreads == 64 ? 1 : 0;

            chkClipboard = new CheckBox
            {
                Text = "Tự động bắt link khi Copy (Clipboard)",
                Location = new Point(20, 54),
                AutoSize = true,
                Checked = agent.ClipboardEnabled
            };

            chkBrowser = new CheckBox
            {
                Text = "Tự động bắt link từ mọi Trình duyệt (Chrome / Edge / Cốc Cốc / Firefox)",
                Location = new Point(20, 82),
                AutoSize = true,
                Checked = agent.BrowserInterceptEnabled
            };

            chkAutoProgress = new CheckBox
            {
                Text = "Tự động mở hộp thoại Tiến trình tải 64/128 luồng (IdmProgressForm)",
                Location = new Point(20, 110),
                AutoSize = true,
                Checked = agent.AutoShowProgress
            };

            chkCatchAllFormats = new CheckBox
            {
                Text = "Bắt & tải TẤT CẢ mọi định dạng tệp trên Internet (Không giới hạn đuôi file)",
                Location = new Point(20, 138),
                AutoSize = true,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                ForeColor = Color.FromArgb(5, 150, 105),
                Checked = agent.CatchAllFileFormats
            };

            Label lTypes = new Label
            {
                Text = "Danh sách các loại tệp tự động bắt đầu tải xuống (Chuẩn IDM + Mở rộng):",
                Location = new Point(20, 168),
                AutoSize = true
            };

            txtFileTypes = new TextBox
            {
                Location = new Point(20, 190),
                Size = new Size(495, 110),
                Multiline = true,
                ScrollBars = ScrollBars.Vertical,
                BorderStyle = BorderStyle.FixedSingle,
                Text = agent.CustomFileTypes
            };

            Label lLimit = new Label { Text = "Giới hạn tốc độ toàn cục (KB/s, 0 = Không giới hạn):", Location = new Point(20, 316), AutoSize = true };
            numGlobalLimit = new NumericUpDown
            {
                Location = new Point(385, 313),
                Size = new Size(130, 24),
                Minimum = 0,
                Maximum = 1048576,
                Value = initialGlobalLimitKb
            };

            Button btnDefaultTypes = new Button { Text = "Khôi phục mặc định", Location = new Point(20, 362), Size = new Size(150, 32), UseVisualStyleBackColor = true };
            btnDefaultTypes.Click += delegate { txtFileTypes.Text = TrayAgentContext.DefaultIdmFileTypes; };

            Button btnOk = new Button { Text = "Lưu cấu hình", Location = new Point(315, 362), Size = new Size(110, 32), BackColor = Color.FromArgb(0, 120, 215), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
            btnOk.FlatAppearance.BorderSize = 0;
            btnOk.Click += delegate
            {
                agent.DefaultThreads = cmbThreads.SelectedIndex == 1 ? 64 : 128;
                agent.SetClipboardEnabled(chkClipboard.Checked);
                agent.SetBrowserInterceptEnabled(chkBrowser.Checked);
                agent.AutoShowProgress = chkAutoProgress.Checked;
                agent.CatchAllFileFormats = chkCatchAllFormats.Checked;
                agent.CustomFileTypes = txtFileTypes.Text;

                long newLimitKb = (long)numGlobalLimit.Value;
                if (newLimitKb != initialGlobalLimitKb)
                {
                    long bps = newLimitKb * 1024L;
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try
                        {
                            JavaScriptSerializer js = new JavaScriptSerializer();
                            Dictionary<string, object> p = new Dictionary<string, object>();
                            p["bps"] = bps;
                            TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/limit", js.Serialize(p), 2500);
                        }
                        catch { }
                    });
                }
                DialogResult = DialogResult.OK;
                Close();
            };

            Button btnCancel = new Button { Text = "Hủy", Location = new Point(435, 362), Size = new Size(80, 32), UseVisualStyleBackColor = true };
            btnCancel.Click += delegate { Close(); };

            Controls.AddRange(new Control[] { l1, cmbThreads, chkClipboard, chkBrowser, chkAutoProgress, chkCatchAllFormats, lTypes, txtFileTypes, lLimit, numGlobalLimit, btnDefaultTypes, btnOk, btnCancel });
            AcceptButton = btnOk;
            CancelButton = btnCancel;
        }
    }

    internal sealed class BatchSchedulerForm : Form
    {
        private readonly TrayAgentContext agent;
        private TabControl tabs;
        private TextBox txtUrls;
        private ComboBox cmbThreads;
        private CheckBox chkEnableScheduler;
        private NumericUpDown numMaxConcurrent;
        private NumericUpDown numRetrySec;
        private TextBox txtStartAt;
        private TextBox txtStopAt;
        private CheckBox chkAutoDefender;
        private ComboBox cmbDoneAction;

        public BatchSchedulerForm(TrayAgentContext ownerAgent)
        {
            agent = ownerAgent;
            Text = "Bộ lập lịch Hẹn giờ & Tải hàng loạt (IDM Scheduler) — Duytai";
            ClientSize = new Size(590, 405);
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            tabs = new TabControl { Location = new Point(12, 12), Size = new Size(566, 338) };

            // Tab 1: Tải hàng loạt (Batch URL & Wildcard Pattern)
            TabPage tabBatch = new TabPage("Tải hàng loạt & Mẫu URL [01-10]") { BackColor = Color.White };
            Label lblHint = new Label
            {
                Text = "Nhập danh sách URL (mỗi dòng 1 link) hoặc mẫu tự sinh (vd: https://host/file_[01-10].zip):",
                Location = new Point(14, 14),
                AutoSize = true
            };

            txtUrls = new TextBox
            {
                Location = new Point(14, 38),
                Size = new Size(530, 175),
                Multiline = true,
                ScrollBars = ScrollBars.Vertical,
                BorderStyle = BorderStyle.FixedSingle
            };

            Label lThreads = new Label { Text = "Số luồng mỗi tệp:", Location = new Point(14, 226), AutoSize = true };
            cmbThreads = new ComboBox { Location = new Point(135, 222), Size = new Size(195, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            cmbThreads.Items.Add("128 Luồng (Extreme — mặc định)");
            cmbThreads.Items.Add("64 Luồng (Hyper-Turbo)");
            cmbThreads.SelectedIndex = agent.DefaultThreads == 64 ? 1 : 0;

            Button btnTestIpsw = new Button { Text = "+ Chèn Test IPSW.me", Location = new Point(14, 260), Size = new Size(168, 28), UseVisualStyleBackColor = true };
            btnTestIpsw.Click += delegate { AppendLine("https://ipsw.me/download/Mac15,12/23F79/"); };

            Button btnTestYt = new Button { Text = "+ Chèn Test YouTube", Location = new Point(192, 260), Size = new Size(168, 28), UseVisualStyleBackColor = true };
            btnTestYt.Click += delegate { AppendLine("https://www.youtube.com/watch?v=KxMqSz8qVSg"); };

            Button btnTestNode = new Button { Text = "+ Chèn Node.js ZIP", Location = new Point(370, 260), Size = new Size(174, 28), UseVisualStyleBackColor = true };
            btnTestNode.Click += delegate { AppendLine("https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip"); };

            tabBatch.Controls.AddRange(new Control[] { lblHint, txtUrls, lThreads, cmbThreads, btnTestIpsw, btnTestYt, btnTestNode });

            // Tab 2: Lập lịch Hẹn giờ & Hàng đợi (IDM Scheduler)
            TabPage tabSched = new TabPage("Lập lịch Hẹn giờ & Hàng đợi (Scheduler)") { BackColor = Color.White };

            chkEnableScheduler = new CheckBox
            {
                Text = "Bật Bộ lập lịch tự động & Đồng bộ hóa Hàng đợi (IDM Scheduler)",
                Location = new Point(18, 18),
                AutoSize = true,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Checked = true
            };

            Label lConc = new Label { Text = "Số tệp tải đồng thời tối đa trong hàng đợi (1 - 16):", Location = new Point(18, 56), AutoSize = true };
            numMaxConcurrent = new NumericUpDown { Location = new Point(365, 53), Size = new Size(90, 24), Minimum = 1, Maximum = 16, Value = 4 };

            Label lRetry = new Label { Text = "Tự động thử tải lại tệp bị lỗi sau mỗi (giây, chuẩn IDM = 30s):", Location = new Point(18, 92), AutoSize = true };
            numRetrySec = new NumericUpDown { Location = new Point(365, 89), Size = new Size(90, 24), Minimum = 10, Maximum = 3600, Value = 30 };

            Label lStartAt = new Label { Text = "Giờ tự động bắt đầu hàng đợi (HH:mm, để trống = chạy ngay):", Location = new Point(18, 128), AutoSize = true };
            txtStartAt = new TextBox { Location = new Point(365, 125), Size = new Size(90, 24), BorderStyle = BorderStyle.FixedSingle, Text = "" };

            Label lStopAt = new Label { Text = "Giờ tự động tạm dừng hàng đợi (HH:mm, để trống = không dừng):", Location = new Point(18, 164), AutoSize = true };
            txtStopAt = new TextBox { Location = new Point(365, 161), Size = new Size(90, 24), BorderStyle = BorderStyle.FixedSingle, Text = "" };

            chkAutoDefender = new CheckBox
            {
                Text = "Tự động quét Virus bằng Windows Defender & kiểm tra SHA-256 khi tải xong",
                Location = new Point(18, 202),
                AutoSize = true,
                Checked = true
            };

            Label lDoneAct = new Label { Text = "Hành động khi hoàn tất toàn bộ hàng đợi:", Location = new Point(18, 240), AutoSize = true };
            cmbDoneAction = new ComboBox { Location = new Point(265, 236), Size = new Size(270, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            cmbDoneAction.Items.Add("Không làm gì (Giữ ứng dụng chạy)");
            cmbDoneAction.Items.Add("Tự động mở thư mục Tải xuống");
            cmbDoneAction.Items.Add("Đưa máy tính vào chế độ Ngủ (Sleep)");
            cmbDoneAction.Items.Add("Tắt máy tính khi tải xong (Shutdown PC)");
            cmbDoneAction.SelectedIndex = 0;

            tabSched.Controls.AddRange(new Control[] { chkEnableScheduler, lConc, numMaxConcurrent, lRetry, numRetrySec, lStartAt, txtStartAt, lStopAt, txtStopAt, chkAutoDefender, lDoneAct, cmbDoneAction });

            tabs.TabPages.Add(tabBatch);
            tabs.TabPages.Add(tabSched);

            Button btnGo = new Button
            {
                Text = "⚡ Lưu Lập Lịch & Bắt Đầu Tải",
                Location = new Point(235, 360),
                Size = new Size(245, 34),
                BackColor = Color.FromArgb(0, 120, 215),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.25f, FontStyle.Bold)
            };
            btnGo.FlatAppearance.BorderSize = 0;
            btnGo.Click += delegate { SubmitBatchAndScheduler(); };

            Button btnClose = new Button { Text = "Đóng", Location = new Point(490, 360), Size = new Size(88, 34), UseVisualStyleBackColor = true };
            btnClose.Click += delegate { Close(); };

            Controls.AddRange(new Control[] { tabs, btnGo, btnClose });
            LoadSchedulerConfigAsync();
        }

        private void LoadSchedulerConfigAsync()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string json = TrayAgentContext.HttpRequest("GET", Program.AppUrl + "/api/scheduler", null, 2500);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                    if (d == null) return;
                    bool en = TrayAgentContext.GetDictBool(d, "enabled", true);
                    int maxC = (int)Math.Max(1, Math.Min(16, TrayAgentContext.GetDictLong(d, "maxConcurrent", 4)));
                    int retryS = (int)Math.Max(10, Math.Min(3600, TrayAgentContext.GetDictLong(d, "autoRetryIntervalSec", 30)));
                    string startT = TrayAgentContext.GetDictString(d, "startAtTime") ?? "";
                    string stopT = TrayAgentContext.GetDictString(d, "stopAtTime") ?? "";
                    bool autoAv = TrayAgentContext.GetDictBool(d, "autoAntivirusScan", true);
                    string doneAct = (TrayAgentContext.GetDictString(d, "onCompleteAction") ?? "none").ToLowerInvariant();
                    int doneIdx = 0;
                    if (doneAct == "open-folder") doneIdx = 1;
                    else if (doneAct == "sleep") doneIdx = 2;
                    else if (doneAct == "shutdown") doneIdx = 3;

                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        chkEnableScheduler.Checked = en;
                        numMaxConcurrent.Value = maxC;
                        numRetrySec.Value = retryS;
                        txtStartAt.Text = startT;
                        txtStopAt.Text = stopT;
                        chkAutoDefender.Checked = autoAv;
                        if (doneIdx >= 0 && doneIdx < cmbDoneAction.Items.Count) cmbDoneAction.SelectedIndex = doneIdx;
                    }));
                }
                catch { }
            });
        }

        private void AppendLine(string url)
        {
            if (string.IsNullOrEmpty(txtUrls.Text)) txtUrls.Text = url;
            else txtUrls.AppendText(Environment.NewLine + url);
        }

        private void SubmitBatchAndScheduler()
        {
            string raw = (txtUrls.Text ?? "").Trim();
            int threads = cmbThreads.SelectedIndex == 1 ? 128 : 64;
            bool schedEnabled = chkEnableScheduler.Checked;
            int maxConc = (int)numMaxConcurrent.Value;
            int retrySec = (int)numRetrySec.Value;
            string startAt = (txtStartAt.Text ?? "").Trim();
            string stopAt = (txtStopAt.Text ?? "").Trim();
            bool autoAv = chkAutoDefender.Checked;
            int doneIdx = cmbDoneAction.SelectedIndex;
            string doneAction = doneIdx == 1 ? "open-folder" : (doneIdx == 2 ? "sleep" : (doneIdx == 3 ? "shutdown" : "none"));

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    agent.EnsureServerRunningSync(4000);
                    JavaScriptSerializer js = new JavaScriptSerializer();

                    Dictionary<string, object> sp = new Dictionary<string, object>();
                    sp["enabled"] = schedEnabled;
                    sp["maxConcurrent"] = maxConc;
                    sp["autoRetryIntervalSec"] = retrySec;
                    sp["startAtTime"] = startAt;
                    sp["stopAtTime"] = stopAt;
                    sp["autoAntivirusScan"] = autoAv;
                    sp["onCompleteAction"] = doneAction;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/scheduler", js.Serialize(sp), 4000);

                    if (!string.IsNullOrEmpty(raw))
                    {
                        Dictionary<string, object> p = new Dictionary<string, object>();
                        p["text"] = raw;
                        p["maxConnections"] = threads;
                        TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/batch", js.Serialize(p), 5000);
                    }
                }
                catch { }
                try
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        agent.RefreshMainFormNow();
                        Close();
                    }));
                }
                catch { }
            });
        }
    }

    internal sealed class SiteGrabberForm : Form
    {
        private readonly TrayAgentContext agent;
        private TextBox txtPageUrl;
        private ComboBox cmbFilter;
        private Button btnScan;
        private Label lblStatus;
        private DoubleBufferedListView listLinks;

        public SiteGrabberForm(TrayAgentContext ownerAgent, string initialUrl)
        {
            agent = ownerAgent;
            Text = "Duytai Site Grabber — Quét & Tải Toàn Bộ Tệp Trên Trang Web (IDM Spider)";
            ClientSize = new Size(780, 500);
            MinimumSize = new Size(680, 420);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            TopMost = true;
            try { Icon = agent.SharedIcon; } catch { }

            Label lUrl = new Label { Text = "URL Trang web cần quét:", Location = new Point(14, 18), AutoSize = true };
            txtPageUrl = new TextBox
            {
                Location = new Point(165, 14),
                Size = new Size(340, 24),
                BorderStyle = BorderStyle.FixedSingle,
                Text = string.IsNullOrEmpty(initialUrl) ? "https://nodejs.org/dist/v22.14.0/" : initialUrl
            };

            cmbFilter = new ComboBox { Location = new Point(512, 14), Size = new Size(145, 24), DropDownStyle = ComboBoxStyle.DropDownList };
            cmbFilter.Items.Add("Tất cả định dạng");
            cmbFilter.Items.Add("Compressed (Nén)");
            cmbFilter.Items.Add("Programs (PM)");
            cmbFilter.Items.Add("Video");
            cmbFilter.Items.Add("Music (Âm nhạc)");
            cmbFilter.Items.Add("Documents (Tài liệu)");
            cmbFilter.Items.Add("Firmware_ISO");
            cmbFilter.Items.Add("Images (Hình ảnh)");
            cmbFilter.SelectedIndex = 0;

            btnScan = new Button
            {
                Text = "🔍 Quét Ngay",
                Location = new Point(664, 12),
                Size = new Size(102, 28),
                BackColor = Color.FromArgb(0, 120, 215),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold)
            };
            btnScan.FlatAppearance.BorderSize = 0;
            btnScan.Click += delegate { RunGrabberScan(); };

            lblStatus = new Label
            {
                Text = "Nhập URL bất kỳ để quét toàn bộ tệp (ZIP, RAR, 7Z, EXE, MSI, ISO, IPSW, MP4, MP3, PDF, DOC, XLS...) trên trang.",
                Location = new Point(14, 46),
                Size = new Size(750, 20),
                ForeColor = Color.FromArgb(5, 150, 105)
            };

            listLinks = new DoubleBufferedListView
            {
                Location = new Point(14, 70),
                Size = new Size(752, 372),
                Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right,
                View = View.Details,
                CheckBoxes = true,
                FullRowSelect = true,
                GridLines = true
            };
            listLinks.Columns.Add("Tên tệp phát hiện", 230);
            listLinks.Columns.Add("Thể loại", 110);
            listLinks.Columns.Add("Định dạng", 75);
            listLinks.Columns.Add("Địa chỉ URL đầy đủ", 315);

            Button btnCheckAll = new Button { Text = "Chọn tất cả", Location = new Point(14, 454), Size = new Size(105, 34), Anchor = AnchorStyles.Bottom | AnchorStyles.Left, UseVisualStyleBackColor = true };
            btnCheckAll.Click += delegate { foreach (ListViewItem it in listLinks.Items) it.Checked = true; };

            Button btnUncheckAll = new Button { Text = "Bỏ chọn", Location = new Point(126, 454), Size = new Size(95, 34), Anchor = AnchorStyles.Bottom | AnchorStyles.Left, UseVisualStyleBackColor = true };
            btnUncheckAll.Click += delegate { foreach (ListViewItem it in listLinks.Items) it.Checked = false; };

            Button btnDownloadChecked = new Button
            {
                Text = "⚡ Tải các mục đã chọn (64/128 Luồng)",
                Location = new Point(415, 454),
                Size = new Size(255, 34),
                Anchor = AnchorStyles.Bottom | AnchorStyles.Right,
                BackColor = Color.FromArgb(5, 150, 105),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.25f, FontStyle.Bold)
            };
            btnDownloadChecked.FlatAppearance.BorderSize = 0;
            btnDownloadChecked.Click += delegate { DownloadCheckedItems(); };

            Button btnClose = new Button { Text = "Đóng", Location = new Point(678, 454), Size = new Size(88, 34), Anchor = AnchorStyles.Bottom | AnchorStyles.Right, UseVisualStyleBackColor = true };
            btnClose.Click += delegate { Close(); };

            Controls.AddRange(new Control[] { lUrl, txtPageUrl, cmbFilter, btnScan, lblStatus, listLinks, btnCheckAll, btnUncheckAll, btnDownloadChecked, btnClose });
        }

        private void RunGrabberScan()
        {
            string url = (txtPageUrl.Text ?? "").Trim();
            if (string.IsNullOrEmpty(url)) return;
            string[] catMap = new string[] { "all", "Compressed", "Programs", "Video", "Music", "Documents", "Firmware_ISO", "Images" };
            string filterCat = cmbFilter.SelectedIndex >= 0 && cmbFilter.SelectedIndex < catMap.Length ? catMap[cmbFilter.SelectedIndex] : "all";

            btnScan.Enabled = false;
            lblStatus.ForeColor = Color.FromArgb(0, 102, 204);
            lblStatus.Text = "Đang quét trang web và phân tích toàn bộ liên kết tệp tải xuống...";
            listLinks.Items.Clear();

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    agent.EnsureServerRunningSync(4000);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["url"] = url;
                    p["filterCategory"] = filterCat;
                    string json = TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/grabber", js.Serialize(p), 15000);
                    Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                    object[] arr = null;
                    if (d != null)
                    {
                        object itemsObj;
                        if (d.TryGetValue("items", out itemsObj)) arr = itemsObj as object[];
                    }

                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        btnScan.Enabled = true;
                        listLinks.BeginUpdate();
                        try
                        {
                            if (arr != null)
                            {
                                for (int i = 0; i < arr.Length; i++)
                                {
                                    Dictionary<string, object> item = arr[i] as Dictionary<string, object>;
                                    if (item == null) continue;
                                    string fn = TrayAgentContext.GetDictString(item, "fileName") ?? "file";
                                    string cat = TrayAgentContext.GetDictString(item, "category") ?? "General";
                                    string ext = (TrayAgentContext.GetDictString(item, "ext") ?? "").ToUpperInvariant();
                                    string itemUrl = TrayAgentContext.GetDictString(item, "url") ?? "";
                                    ListViewItem lvi = new ListViewItem(fn);
                                    lvi.SubItems.Add(cat);
                                    lvi.SubItems.Add(ext);
                                    lvi.SubItems.Add(itemUrl);
                                    lvi.Tag = itemUrl;
                                    lvi.Checked = cat != "General" && cat != "Images";
                                    listLinks.Items.Add(lvi);
                                }
                            }
                        }
                        finally
                        {
                            listLinks.EndUpdate();
                        }
                        lblStatus.ForeColor = Color.FromArgb(5, 150, 105);
                        lblStatus.Text = string.Format("✓ Đã tìm thấy {0} liên kết trên trang. Tích chọn các tệp cần tải rồi bấm 'Tải các mục đã chọn'.", listLinks.Items.Count);
                    }));
                }
                catch (Exception ex)
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        btnScan.Enabled = true;
                        lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                        lblStatus.Text = "Lỗi quét trang web: " + ex.Message;
                    }));
                }
            });
        }

        private void DownloadCheckedItems()
        {
            List<string> urls = new List<string>();
            foreach (ListViewItem it in listLinks.Items)
            {
                if (it.Checked && it.Tag is string)
                {
                    urls.Add((string)it.Tag);
                }
            }
            if (urls.Count == 0) return;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["urls"] = urls.ToArray();
                    p["maxConnections"] = agent.DefaultThreads;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/batch", js.Serialize(p), 6000);
                }
                catch { }
                agent.RunOnUiThread(new MethodInvoker(delegate
                {
                    if (!IsDisposed)
                    {
                        agent.RefreshMainFormNow();
                        Close();
                    }
                }));
            });
        }
    }

    internal sealed class ZipPreviewForm : Form
    {
        private readonly TrayAgentContext agent;
        private readonly string jobId;
        private readonly string targetUrl;
        private Label lblSummary;
        private DoubleBufferedListView listEntries;

        public ZipPreviewForm(TrayAgentContext ownerAgent, string id, string url, string fileName)
        {
            agent = ownerAgent;
            jobId = id;
            targetUrl = url;

            Text = "Xem trước nội dung tệp ZIP — " + (string.IsNullOrEmpty(fileName) ? "Duytai 64-Bit" : fileName);
            ClientSize = new Size(660, 420);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            TopMost = true;
            try { Icon = agent.SharedIcon; } catch { }

            lblSummary = new Label
            {
                Text = "Đang đọc mục lục tệp ZIP (HTTP Range End-of-Central-Directory)...",
                Location = new Point(14, 14),
                Size = new Size(630, 22),
                ForeColor = Color.FromArgb(0, 102, 204),
                Font = new Font("Segoe UI", 9f, FontStyle.Bold)
            };

            listEntries = new DoubleBufferedListView
            {
                Location = new Point(14, 42),
                Size = new Size(632, 325),
                Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right,
                View = View.Details,
                FullRowSelect = true,
                GridLines = true
            };
            listEntries.Columns.Add("Đường dẫn tệp bên trong gói ZIP", 360);
            listEntries.Columns.Add("Kích thước gốc", 125, HorizontalAlignment.Right);
            listEntries.Columns.Add("Kích thước nén", 125, HorizontalAlignment.Right);

            Button btnClose = new Button { Text = "Đóng", Location = new Point(556, 376), Size = new Size(90, 32), Anchor = AnchorStyles.Bottom | AnchorStyles.Right, UseVisualStyleBackColor = true };
            btnClose.Click += delegate { Close(); };

            Controls.AddRange(new Control[] { lblSummary, listEntries, btnClose });
            LoadZipPreviewAsync();
        }

        private void LoadZipPreviewAsync()
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    if (!string.IsNullOrEmpty(jobId)) p["jobId"] = jobId;
                    if (!string.IsNullOrEmpty(targetUrl)) p["url"] = targetUrl;

                    string json = TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/zip-preview", js.Serialize(p), 12000);
                    Dictionary<string, object> d = js.DeserializeObject(json) as Dictionary<string, object>;
                    object[] entries = null;
                    long totalEntries = 0;
                    long totalUncomp = 0;
                    string src = "";
                    if (d != null)
                    {
                        totalEntries = TrayAgentContext.GetDictLong(d, "totalEntries", 0);
                        totalUncomp = TrayAgentContext.GetDictLong(d, "totalUncompressed", 0);
                        src = TrayAgentContext.GetDictString(d, "source") ?? "";
                        object eObj;
                        if (d.TryGetValue("entries", out eObj)) entries = eObj as object[];
                    }

                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (IsDisposed) return;
                        listEntries.BeginUpdate();
                        try
                        {
                            if (entries != null)
                            {
                                for (int i = 0; i < entries.Length; i++)
                                {
                                    Dictionary<string, object> ent = entries[i] as Dictionary<string, object>;
                                    if (ent == null) continue;
                                    string name = TrayAgentContext.GetDictString(ent, "name") ?? "";
                                    long uncomp = TrayAgentContext.GetDictLong(ent, "uncompressedSize", 0);
                                    long comp = TrayAgentContext.GetDictLong(ent, "compressedSize", 0);
                                    ListViewItem lvi = new ListViewItem(name);
                                    lvi.SubItems.Add(IdmFormat.FormatBytes(uncomp));
                                    lvi.SubItems.Add(IdmFormat.FormatBytes(comp));
                                    listEntries.Items.Add(lvi);
                                }
                            }
                        }
                        finally
                        {
                            listEntries.EndUpdate();
                        }
                        lblSummary.ForeColor = Color.FromArgb(5, 150, 105);
                        lblSummary.Text = string.Format("✓ Tổng số mục trong ZIP: {0} tệp • Dung lượng giải nén: {1} ({2})", totalEntries, IdmFormat.FormatBytes(totalUncomp), src == "local-file" ? "Đọc từ ổ đĩa" : "Đọc từ xa qua HTTP Range");
                    }));
                }
                catch (Exception ex)
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (!IsDisposed)
                        {
                            lblSummary.ForeColor = Color.FromArgb(220, 38, 38);
                            lblSummary.Text = "Không thể đọc mục lục ZIP: " + ex.Message;
                        }
                    }));
                }
            });
        }
    }

    internal sealed class RefreshUrlForm : Form
    {
        private readonly TrayAgentContext agent;
        private readonly JobSnapshot job;
        private TextBox txtNewUrl;
        private CheckBox chkForce;
        private Label lblStatus;

        public RefreshUrlForm(TrayAgentContext ownerAgent, JobSnapshot targetJob)
        {
            agent = ownerAgent;
            job = targetJob;

            Text = "Làm mới địa chỉ tải xuống (Refresh Download Address) — Duytai";
            ClientSize = new Size(560, 225);
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            try { Icon = agent.SharedIcon; } catch { }

            Label lInfo = new Label
            {
                Text = string.Format("Tệp: {0} ({1} / {2} — giữ nguyên 100% dữ liệu đã tải)", job.FileName, IdmFormat.FormatBytes(job.DownloadedBytes), IdmFormat.FormatBytes(job.TotalBytes)),
                Location = new Point(16, 16),
                Size = new Size(528, 20),
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                ForeColor = Color.FromArgb(0, 102, 204)
            };

            Label lNew = new Label { Text = "Nhập hoặc dán địa chỉ URL mới (Token mới):", Location = new Point(16, 48), AutoSize = true };
            txtNewUrl = new TextBox
            {
                Location = new Point(16, 72),
                Size = new Size(528, 24),
                BorderStyle = BorderStyle.FixedSingle,
                Text = job.Url ?? ""
            };

            chkForce = new CheckBox
            {
                Text = "Bỏ qua kiểm tra ETag nếu máy chủ CDN đổi chữ ký phiên tải",
                Location = new Point(16, 106),
                AutoSize = true,
                Checked = true
            };

            lblStatus = new Label { Text = "", Location = new Point(16, 136), Size = new Size(528, 20), ForeColor = Color.FromArgb(217, 119, 6) };

            Button btnApply = new Button
            {
                Text = "🔄 Cập nhật URL & Tải tiếp ngay",
                Location = new Point(220, 172),
                Size = new Size(225, 34),
                BackColor = Color.FromArgb(0, 120, 215),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold)
            };
            btnApply.FlatAppearance.BorderSize = 0;
            btnApply.Click += delegate { ApplyRefresh(); };

            Button btnCancel = new Button { Text = "Đóng", Location = new Point(455, 172), Size = new Size(88, 34), UseVisualStyleBackColor = true };
            btnCancel.Click += delegate { Close(); };

            Controls.AddRange(new Control[] { lInfo, lNew, txtNewUrl, chkForce, lblStatus, btnApply, btnCancel });
        }

        private void ApplyRefresh()
        {
            string u = (txtNewUrl.Text ?? "").Trim();
            if (string.IsNullOrEmpty(u)) return;
            lblStatus.Text = "Đang xác thực URL mới và khôi phục phiên tải...";
            bool force = chkForce.Checked;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    p["url"] = u;
                    p["force"] = force;
                    TrayAgentContext.HttpRequest("POST", Program.AppUrl + "/api/jobs/" + Uri.EscapeDataString(job.Id) + "/refresh-url", js.Serialize(p), 8000);
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (!IsDisposed)
                        {
                            agent.RefreshMainFormNow();
                            Close();
                        }
                    }));
                }
                catch (Exception ex)
                {
                    agent.RunOnUiThread(new MethodInvoker(delegate
                    {
                        if (!IsDisposed)
                        {
                            lblStatus.ForeColor = Color.FromArgb(220, 38, 38);
                            lblStatus.Text = "Lỗi làm mới URL: " + ex.Message;
                        }
                    }));
                }
            });
        }
    }

    internal sealed class FloatingDropBoxForm : Form
    {
        private readonly TrayAgentContext agent;
        private Point dragStart;
        private bool dragging = false;
        private string speedText = "0,00 MB/s";
        private int activeJobs = 0;

        public FloatingDropBoxForm(TrayAgentContext ownerAgent)
        {
            agent = ownerAgent;
            Text = "Giỏ thả link Duytai";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(165, 58);
            TopMost = true;
            ShowInTaskbar = false;
            AllowDrop = true;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(15, 23, 42);

            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(wa.Right - Width - 18, wa.Bottom - Height - 18);

            ContextMenuStrip cm = new ContextMenuStrip();
            cm.Items.Add("Mở cửa sổ chính Duytai", null, delegate { agent.ShowMainForm(); });
            cm.Items.Add("Thêm URL tải xuống...", null, delegate { agent.ShowDownloadDialog("", null, null, null, "Giỏ thả link"); });
            cm.Items.Add("Mở Duytai Site Grabber...", null, delegate { agent.ShowSiteGrabberDialog(""); });
            cm.Items.Add(new ToolStripSeparator());
            cm.Items.Add("Ẩn Giỏ thả link nổi", null, delegate { Hide(); });
            ContextMenuStrip = cm;

            MouseDown += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) { dragging = true; dragStart = e.Location; }
            };
            MouseMove += delegate(object s, MouseEventArgs e)
            {
                if (dragging)
                {
                    Location = new Point(Left + e.X - dragStart.X, Top + e.Y - dragStart.Y);
                }
            };
            MouseUp += delegate { dragging = false; };
            DoubleClick += delegate { agent.ShowMainForm(); };

            DragEnter += delegate(object s, DragEventArgs e)
            {
                if (e.Data.GetDataPresent(DataFormats.UnicodeText) || e.Data.GetDataPresent(DataFormats.Text) || e.Data.GetDataPresent(DataFormats.FileDrop))
                {
                    e.Effect = DragDropEffects.Copy;
                }
            };
            DragDrop += delegate(object s, DragEventArgs e)
            {
                try
                {
                    string dropped = e.Data.GetData(DataFormats.UnicodeText) as string ?? e.Data.GetData(DataFormats.Text) as string;
                    if (!string.IsNullOrEmpty(dropped))
                    {
                        dropped = dropped.Trim();
                        if (dropped.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                            dropped.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                        {
                            agent.ShowDownloadDialog(dropped, null, null, null, "Kéo-Thả vào Giỏ Duytai");
                        }
                    }
                }
                catch { }
            };
        }

        public void UpdateTelemetry(long bps, int active)
        {
            activeJobs = active;
            speedText = bps > 0 ? IdmFormat.FormatSpeed(bps, false) : "Sẵn sàng";
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            using (Pen borderPen = new Pen(Color.FromArgb(14, 165, 233), 2f))
            {
                g.DrawRectangle(borderPen, 1, 1, Width - 2, Height - 2);
            }
            if (agent.SharedIcon != null)
            {
                g.DrawIcon(agent.SharedIcon, new Rectangle(10, 13, 32, 32));
            }
            using (Font fTitle = new Font("Segoe UI", 8.75f, FontStyle.Bold))
            using (Font fSub = new Font("Segoe UI", 8f, FontStyle.Regular))
            using (SolidBrush bWhite = new SolidBrush(Color.White))
            using (SolidBrush bCyan = new SolidBrush(Color.FromArgb(56, 189, 248)))
            {
                g.DrawString("DUYTAI DROPBOX", fTitle, bWhite, 48f, 9f);
                g.DrawString(string.Format("{0} ({1} tải)", speedText, activeJobs), fSub, bCyan, 48f, 29f);
            }
        }
    }
}
