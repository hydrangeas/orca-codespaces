using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

// Replace only the dedicated alias file. File.Replace retains the target ACL on Windows.
// The staging file is created in the same directory and never includes key material.
internal static class ConfigFile
{
    // Keep this layout in sync with sshConfig and the optional relay marker.
    static bool IsDedicatedConfig(string text, string alias)
    {
        var normalized = text.Replace("\r\n", "\n");
        if (normalized.Contains('\0') || normalized.Contains('\r')) return false;
        var lines = normalized.TrimEnd('\n').Split('\n');
        if (lines.Length < 7 || lines[0] != "Host " + alias) return false;
        int next = lines[5].StartsWith("# OrcaCodespaces-v1 ", StringComparison.Ordinal) ? 6 : 5;
        // Preserve legacy blocks on restore. New blocks require both forwarding guards.
        if (lines.Length != next + 2 && !(lines.Length == next + 4
            && lines[next].Trim() == "ForwardAgent no" && lines[next + 1].Trim() == "ForwardX11 no")) return false;
        return lines[1].TrimStart().StartsWith("User ", StringComparison.Ordinal)
            && lines[2].TrimStart().StartsWith("IdentityFile ", StringComparison.Ordinal)
            && lines[3].Trim() == "IdentitiesOnly yes"
            && lines[4].TrimStart().StartsWith("ProxyCommand ", StringComparison.Ordinal)
            && lines[^2].Trim() == "StrictHostKeyChecking accept-new"
            && lines[^1].Trim() == "UserKnownHostsFile ~/.ssh/" + alias + ".known_hosts";
    }

    internal static int Replace(string alias, string digest)
    {
        if (!Regex.IsMatch(digest, "^[a-f0-9]{64}$")) return 2;
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh");
        string file = Path.Combine(root, alias + ".conf");
        string stage = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        string next = Encoding.UTF8.GetString(Convert.FromBase64String(Console.ReadLine() ?? ""));
        if (!IsDedicatedConfig(next, alias)) return 2;
        if (new DirectoryInfo(root).Attributes.HasFlag(FileAttributes.ReparsePoint)) return 2;
        using var mutex = new Mutex(true, "orca-config-" + alias, new NamedWaitHandleOptions { CurrentUserOnly = true }, out bool created);
        if (!created) return 3;
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            var bytes = Encoding.UTF8.GetBytes(next);
            using (var output = new FileStream(stage, options))
            {
                output.Write(bytes);
                output.Flush(true);
            }
            if (File.GetAttributes(file).HasFlag(FileAttributes.ReparsePoint) ||
                !File.ReadAllBytes(stage).SequenceEqual(bytes) ||
                Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(file))) != digest) return 3;
            File.Replace(stage, file, null);
            return 0;
        }
        finally
        {
            mutex.ReleaseMutex();
            File.Delete(stage);
        }
    }
}
