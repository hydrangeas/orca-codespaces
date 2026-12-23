using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;

internal static class Listener
{
    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int length, bool sort, int family, int kind, int reserved);

    public static bool Owned(Process gh, int port)
    {
        if (gh.HasExited) return false;
        if (OperatingSystem.IsWindows()) return Windows(port, gh.Id);
        if (OperatingSystem.IsLinux())
        {
            string suffix = $":{port:X4}";
            var rows = File.ReadLines("/proc/net/tcp").Skip(1)
                .Where(line => line.Contains(suffix, StringComparison.Ordinal))
                .Select(s => s.Split(' ', StringSplitOptions.RemoveEmptyEntries))
                .Where(f => f[3] == "0A" && f[1].EndsWith(suffix, StringComparison.Ordinal)).Take(2).ToArray();
            if (rows.Length != 1 || rows[0][1] != $"0100007F:{port:X4}") return false;
            var inode = "socket:[" + rows[0][9] + "]";
            return new DirectoryInfo($"/proc/{gh.Id}/fd").EnumerateFiles().Any(f => f.LinkTarget == inode);
        }
        if (!OperatingSystem.IsMacOS()) return false;
        if (!IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
            .Any(ep => ep.Address.Equals(IPAddress.Loopback) && ep.Port == port)) return false;
        using var probe = Process.Start(new ProcessStartInfo("/usr/sbin/lsof")
        {
            UseShellExecute = false, RedirectStandardOutput = true,
            ArgumentList = { "-nP", "-a", "-p", gh.Id.ToString(), "-i4TCP:" + port, "-sTCP:LISTEN", "-Fn" }
        })!;
        if (!probe.WaitForExit(1500)) { probe.Kill(); return false; }
        return probe.ExitCode == 0 && probe.StandardOutput.ReadToEnd().Split('\n').Contains("n127.0.0.1:" + port);
    }

    // TCP_TABLE_OWNER_PID_LISTENER, IPv4 MIB_TCPROW_OWNER_PID.
    static bool Windows(int port, int pid)
    {
        int size = 0;
        if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0) != 122 || size < 4) return false;
        var data = Marshal.AllocHGlobal(size);
        try
        {
            if (GetExtendedTcpTable(data, ref size, false, 2, 3, 0) != 0) return false;
            bool found = false;
            for (int i = 0; i < Marshal.ReadInt32(data); i++)
            {
                int row = 4 + 24 * i;
                if (Marshal.ReadByte(data,row+8)*256 + Marshal.ReadByte(data,row+9) != port) continue;
                if (Marshal.ReadInt32(data,row+4) != 0x0100007f || Marshal.ReadInt32(data,row+20) != pid) return false;
                found = true;
            }
            return found;
        }
        finally { Marshal.FreeHGlobal(data); }
    }
}
