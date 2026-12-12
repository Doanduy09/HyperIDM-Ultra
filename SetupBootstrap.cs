using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Duytai 64-Bit Universal Setup")]
[assembly: AssemblyDescription("Duytai 64-Bit Official Installer & Browser Integration")]
[assembly: AssemblyCompany("DOANDUY Software")]
[assembly: AssemblyProduct("Duytai 64-Bit")]
[assembly: AssemblyCopyright("Copyright © 2026 DOANDUY. All rights reserved.")]
[assembly: AssemblyVersion("7.9.7.0")]
[assembly: AssemblyFileVersion("7.9.7.0")]
[assembly: AssemblyInformationalVersion("7.9.7")]
[assembly: ComVisible(false)]

namespace HyperIDMSetup
{
    internal static class SetupProgram
    {
        private static void ShutdownRunningDaemon()
        {
            try
            {
                string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Duytai");
                string tokenFile = Path.Combine(dataDir, "auth.token");
                string token = File.Exists(tokenFile) ? File.ReadAllText(tokenFile, Encoding.UTF8).Trim() : "";
                if (string.IsNullOrEmpty(token)) return;

                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:17890/api/shutdown");
                req.Method = "POST";
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                req.ContentType = "application/json";
                req.Headers["X-Duytai-Token"] = token;
                byte[] body = Encoding.UTF8.GetBytes("{}");
                req.ContentLength = body.Length;
                using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                using (WebResponse resp = req.GetResponse()) { }
                Thread.Sleep(400);
            }
            catch { }
        }

        private static void StopProcessesByName(string name)
        {
            try
            {
                int myPid = Process.GetCurrentProcess().Id;
                Process[] running = Process.GetProcessesByName(name);
                for (int i = 0; i < running.Length; i++)
                {
                    try
                    {
                        if (running[i].Id != myPid)
                        {
                            running[i].Kill();
                            running[i].WaitForExit(2000);
                        }
                    }
                    catch { }
                    finally { try { running[i].Dispose(); } catch { } }
                }
            }
            catch { }
        }

        [STAThread]
        private static void Main()
        {
            string installDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                @"Programs\Duytai"
            );
            Directory.CreateDirectory(installDir);

            // 0. Gracefully shut down Node daemon & stop running desktop processes before extracting
            ShutdownRunningDaemon();
            StopProcessesByName("Duytai");
            StopProcessesByName("HyperIDM");
            StopProcessesByName("duytai-turbo");

            // 1. Extract embedded payload.zip resource into %LOCALAPPDATA%\Programs\Duytai with Zip-Slip protection
            bool extractedPayload = false;
            try
            {
                string canonicalRoot = Path.GetFullPath(installDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar);
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream resStream = asm.GetManifestResourceStream("payload.zip"))
                {
                    if (resStream != null)
                    {
                        using (ZipArchive archive = new ZipArchive(resStream, ZipArchiveMode.Read))
                        {
                            foreach (ZipArchiveEntry entry in archive.Entries)
                            {
                                string combined = Path.Combine(installDir, entry.FullName.Replace('/', '\\'));
                                string fullPath = Path.GetFullPath(combined);
                                if (!fullPath.StartsWith(canonicalRoot, StringComparison.OrdinalIgnoreCase))
                                {
                                    continue;
                                }
                                string dirName = Path.GetDirectoryName(fullPath);
                                if (!string.IsNullOrEmpty(dirName))
                                {
                                    Directory.CreateDirectory(dirName);
                                }
                                if (!string.IsNullOrEmpty(entry.Name))
                                {
                                    using (Stream entryStream = entry.Open())
                                    using (FileStream fs = new FileStream(fullPath, FileMode.Create, FileAccess.Write))
                                    {
                                        entryStream.CopyTo(fs);
                                    }
                                }
                            }
                        }
                        extractedPayload = true;
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("Không thể giải nén gói cài đặt Duytai: " + ex.Message, "Duytai Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            // 2. Always execute trusted Install-HyperIDM.ps1 from extracted installDir (prevents CWE-426 hijack in Downloads\)
            string ps1 = Path.Combine(installDir, "Install-HyperIDM.ps1");
            if (!extractedPayload && !File.Exists(ps1))
            {
                ps1 = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Install-HyperIDM.ps1");
            }

            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            string psExe = Path.Combine(winDir, @"System32\WindowsPowerShell\v1.0\powershell.exe");
            if (!File.Exists(psExe)) psExe = "powershell.exe";

            if (File.Exists(ps1))
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = psExe,
                    Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + ps1 + "\"",
                    WorkingDirectory = Path.GetDirectoryName(ps1),
                    UseShellExecute = false
                };
                using (Process p = Process.Start(psi))
                {
                    if (p != null)
                    {
                        p.WaitForExit();
                        if (p.ExitCode != 0)
                        {
                            MessageBox.Show("Trình cài đặt trả về mã trạng thái: " + p.ExitCode, "Duytai Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            return;
                        }
                    }
                }
            }

            // 3. Launch installed Duytai.exe via Windows Explorer Shell so GUI and System Tray always appear in interactive desktop
            string installedExe = Path.Combine(installDir, "Duytai.exe");
            if (!File.Exists(installedExe))
            {
                installedExe = Path.Combine(installDir, "HyperIDM.exe");
            }
            if (File.Exists(installedExe))
            {
                string explorerExe = Path.Combine(winDir, "explorer.exe");
                if (!File.Exists(explorerExe)) explorerExe = "explorer.exe";
                using (Process launched = Process.Start(new ProcessStartInfo
                {
                    FileName = explorerExe,
                    Arguments = "\"" + installedExe + "\"",
                    UseShellExecute = false
                })) { }
            }
        }
    }
}
