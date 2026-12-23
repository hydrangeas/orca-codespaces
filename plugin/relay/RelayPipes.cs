using System.Security.Cryptography;
using System.Text;

// Unix sockets have a small path budget. Keep the home path out of the socket
// name and publish the private directory only after its atomic creation.
internal sealed class RelayPipes : IDisposable
{
    static readonly string Location = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh", ".orca-relay-dir");
    const string Prefix = "OrcaCodespaces-v1 ";
    readonly DirectoryInfo? directory;

    static string ReadLocation()
    {
        var file = new FileInfo(Location);
        if (file.LinkTarget != null || file.Length > 512) throw new IOException("Unexpected relay file.");
        string value = File.ReadAllText(Location);
        if (!value.StartsWith(Prefix, StringComparison.Ordinal)) throw new IOException("Unexpected relay file.");
        return value[Prefix.Length..];
    }

    internal RelayPipes()
    {
        if (OperatingSystem.IsWindows()) return;
        bool stale = File.Exists(Location);
        if (stale) ReadLocation(); // Never replace an unrelated file.
        directory = Directory.CreateTempSubdirectory("orca-");
        string stage = Location + "." + Guid.NewGuid().ToString("N");
        try
        {
            Validate(directory.FullName);
            using (var output = new FileStream(stage, new FileStreamOptions {
                Mode = FileMode.CreateNew, Access = FileAccess.Write,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
            }))
                output.Write(Encoding.UTF8.GetBytes(Prefix + directory.FullName));
            File.Move(stage, Location, overwrite: stale);
        }
        catch
        {
            directory.Delete();
            throw;
        }
        finally { File.Delete(stage); }
    }

    static void Validate(string path)
    {
        if (OperatingSystem.IsWindows()) return;
        var info = new DirectoryInfo(path);
        if (!Path.IsPathFullyQualified(path) || !info.Name.StartsWith("orca-", StringComparison.Ordinal) ||
            info.LinkTarget != null || info.UnixFileMode != (UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute) ||
            Encoding.UTF8.GetByteCount(path) + 1 + 16 > 103)
            throw new IOException("Invalid relay directory.");
    }

    internal static string Name(string scope, string key)
    {
        if (OperatingSystem.IsWindows()) return scope + key;
        var path = ReadLocation();
        Validate(path);
        var name = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..16];
        return Path.Combine(path, name);
    }

    public void Dispose()
    {
        if (directory == null) return;
        if (File.Exists(Location) && ReadLocation() == directory.FullName) File.Delete(Location);
        try { directory.Delete(); }
        catch (IOException) { /* A pending pipe may still be closing. Never delete recursively. */ }
    }
}
